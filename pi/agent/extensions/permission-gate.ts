import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getLanguageFromPath, highlightCode, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { truncateToWidth } from "@earendil-works/pi-tui";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "web_search", "fetch_webpage"]);
const WHITELIST_PATH = join(homedir(), ".pi/agent/permission-gate-whitelist.json");
const LEGACY_WHITELIST_PATH = join(homedir(), ".pi/agent/bash-confirm-whitelist.json");
const REQUEST_WINDOW_BODY_LINES = 16;

const DEFAULT_SAFE_COMMANDS = [
  "pwd *",
  "ls *",
  "git status *",
  "git diff *",
];

let approvalQueue: Promise<void> = Promise.resolve();

async function runApprovalOneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const previous = approvalQueue;
  let release!: () => void;
  approvalQueue = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous.catch(() => undefined);

  try {
    return await fn();
  } finally {
    release();
  }
}

function loadSafeCommands(): string[] {
  const path = existsSync(WHITELIST_PATH) ? WHITELIST_PATH : LEGACY_WHITELIST_PATH;
  if (!existsSync(path)) return DEFAULT_SAFE_COMMANDS;

  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_SAFE_COMMANDS;
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return DEFAULT_SAFE_COMMANDS;
  }
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function wildcardMatches(pattern: string, command: string): boolean {
  const normalizedPattern = normalizeCommand(pattern);
  const normalizedCommand = normalizeCommand(command);

  if (normalizedPattern.endsWith(" *")) {
    const base = normalizedPattern.slice(0, -2).trimEnd();
    return normalizedCommand === base || normalizedCommand.startsWith(`${base} `);
  }

  if (normalizedPattern.endsWith("*")) {
    return normalizedCommand.startsWith(normalizedPattern.slice(0, -1));
  }

  return normalizedCommand === normalizedPattern;
}

function isWhitelistedCommand(command: string): boolean {
  return loadSafeCommands().some((entry) => wildcardMatches(entry, command));
}

function saveSafeCommands(commands: string[]): void {
  const unique = Array.from(new Map(commands.map((command) => [normalizeCommand(command), normalizeCommand(command)])).values());
  mkdirSync(dirname(WHITELIST_PATH), { recursive: true });
  writeFileSync(WHITELIST_PATH, `${JSON.stringify(unique, null, 2)}\n`, "utf8");
}

function addSafeCommand(command: string): string {
  const normalized = normalizeCommand(command);
  const commands = loadSafeCommands();
  if (!commands.some((entry) => normalizeCommand(entry) === normalized)) {
    saveSafeCommands([...commands, normalized]);
  }
  return normalized;
}

function getCommandPrefixPattern(command: string): string {
  const firstToken = normalizeCommand(command).split(" ")[0] ?? "";
  return firstToken ? `${firstToken} *` : "";
}

function hasMultipleCommandLines(command: string): boolean {
  return command.split(/\r?\n/).filter((line) => line.trim().length > 0).length > 1;
}

function asRecord(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
}

function summarizeToolCall(toolName: string, input: unknown): string {
  const record = asRecord(input);

  if (toolName === "bash") {
    return String(record?.command ?? "");
  }

  if ((toolName === "write" || toolName === "edit") && record?.path) {
    return `${toolName} ${String(record.path)}`;
  }

  return JSON.stringify(input, null, 2) ?? "";
}

function renderCodeBlock(lines: string[], theme: any, code: string, language: string): void {
  lines.push(theme.fg("dim", `\`\`\`${language}`));
  const highlighted = highlightCode(code, language);
  if (Array.isArray(highlighted)) {
    lines.push(...highlighted);
  } else {
    lines.push(...String(highlighted).split("\n"));
  }
  lines.push(theme.fg("dim", "```"));
}

function renderPermissionLines(toolName: string, input: unknown, theme: any): string[] {
  const record = asRecord(input);
  const lines = [
    theme.fg("warning", theme.bold(`⏸ Pending approval for ${toolName}`)),
    theme.fg("dim", "Review the formatted tool request below."),
    "",
  ];

  if (toolName === "bash") {
    renderCodeBlock(lines, theme, String(record?.command ?? ""), "bash");
    return lines;
  }

  if (toolName === "write" && record) {
    const path = String(record.path ?? "(unknown path)");
    const content = String(record.content ?? "");
    lines.push(`${theme.fg("muted", "path:")} ${theme.fg("accent", path)}`);
    lines.push(`${theme.fg("muted", "content:")}`);
    renderCodeBlock(lines, theme, content, getLanguageFromPath(path) ?? "text");
    return lines;
  }

  if (toolName === "edit" && record) {
    const path = String(record.path ?? "(unknown path)");
    const edits = Array.isArray(record.edits) ? record.edits : [];
    lines.push(`${theme.fg("muted", "path:")} ${theme.fg("accent", path)}`);

    edits.forEach((edit, index) => {
      const item = asRecord(edit);
      const oldText = String(item?.oldText ?? "");
      const newText = String(item?.newText ?? "");
      const diff = [
        ...oldText.split("\n").map((line) => `- ${line}`),
        ...newText.split("\n").map((line) => `+ ${line}`),
      ].join("\n");

      lines.push("");
      lines.push(theme.fg("muted", `edit ${index + 1}:`));
      renderCodeBlock(lines, theme, diff, "diff");
    });

    if (edits.length === 0) {
      renderCodeBlock(lines, theme, JSON.stringify(record, null, 2), "json");
    }

    return lines;
  }

  renderCodeBlock(lines, theme, JSON.stringify(input, null, 2) ?? "", "json");
  return lines;
}

function clampScroll(scrollOffset: number, totalLines: number, windowLines = REQUEST_WINDOW_BODY_LINES): number {
  return Math.max(0, Math.min(scrollOffset, Math.max(0, totalLines - windowLines)));
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (isToolCallEventType("bash", event)) {
      if (hasMultipleCommandLines(event.input.command)) {
        return {
          block: true,
          reason: "Multi-line terminal commands are blocked. Request one command per tool call so each command can be reviewed separately.",
        };
      }

      if (isWhitelistedCommand(event.input.command)) return;
    }

    if (READ_ONLY_TOOLS.has(event.toolName)) return;

    return runApprovalOneAtATime(async () => {
      const details = summarizeToolCall(event.toolName, event.input);

      if (!ctx.hasUI) {
        return {
          block: true,
          reason: `${event.toolName} blocked: no UI available for confirmation.`,
        };
      }

      let scrollOffset = 0;
      let requestExpanded = false;
      let requestRender = () => {};
      let latestTotalLines = 0;
      let latestWindowLines = REQUEST_WINDOW_BODY_LINES;

      const unsubscribeInput = ctx.ui.onTerminalInput((data) => {
        const oldOffset = scrollOffset;

        if (data === "\u001b[5~") scrollOffset -= latestWindowLines;
        else if (data === "\u001b[6~") scrollOffset += latestWindowLines;
        else if (data === "g") scrollOffset = 0;
        else if (data === "G") scrollOffset = Number.MAX_SAFE_INTEGER;
        else return undefined;

        scrollOffset = clampScroll(scrollOffset, latestTotalLines, latestWindowLines);
        if (scrollOffset !== oldOffset) requestRender();
        return undefined;
      });

      ctx.ui.setWidget(
        "permission-gate",
        (_tui, theme) => {
          requestRender = () => _tui.requestRender();

          return {
            render: () => {
              const width = _tui.terminal.columns;
              const allLines = renderPermissionLines(event.toolName, event.input, theme);
              latestTotalLines = allLines.length;
              latestWindowLines = requestExpanded ? Math.max(REQUEST_WINDOW_BODY_LINES, allLines.length) : REQUEST_WINDOW_BODY_LINES;
              scrollOffset = clampScroll(scrollOffset, latestTotalLines, latestWindowLines);

              const end = Math.min(allLines.length, scrollOffset + latestWindowLines);
              const visible = allLines.slice(scrollOffset, end).map((line) => truncateToWidth(line, width));
              while (visible.length < latestWindowLines) visible.push("");

              const position = allLines.length > latestWindowLines
                ? theme.fg("muted", ` lines ${scrollOffset + 1}-${end}/${allLines.length}`)
                : "";
              const expandHint = allLines.length > REQUEST_WINDOW_BODY_LINES
                ? theme.fg("dim", requestExpanded ? " select Collapse request to shorten" : " select Expand request to show all")
                : "";

              return [
                truncateToWidth(theme.fg("warning", "╭─ Permission request") + position, width),
                ...visible,
                truncateToWidth(theme.fg("warning", "╰─") + expandHint, width),
              ];
            },
            invalidate: () => {},
          };
        },
        { placement: "belowEditor" },
      );

      try {
        while (true) {
          const expandOption = requestExpanded ? "Collapse request" : "Expand request";
          const options = isToolCallEventType("bash", event)
            ? ["Yes", "No", expandOption, "Explain", "Allow command", "Reject with reason"]
            : ["Yes", "No", expandOption, "Explain", "Reject with reason"];
          const choice = await ctx.ui.select(`Allow ${event.toolName}?`, options);

          if (choice === "Yes") return;

          if (choice === "Expand request" || choice === "Collapse request") {
            requestExpanded = choice === "Expand request";
            scrollOffset = 0;
            requestRender();
            continue;
          }

          if (choice === "Allow command" && isToolCallEventType("bash", event)) {
            const fullCommand = normalizeCommand(event.input.command);
            const prefixPattern = getCommandPrefixPattern(event.input.command);
            const allowChoice = await ctx.ui.select("Add command to whitelist", [
              `Full command: ${fullCommand}`,
              `Command prefix: ${prefixPattern}`,
              "Cancel",
            ]);

            if (allowChoice?.startsWith("Full command:")) {
              addSafeCommand(fullCommand);
              return;
            }

            if (allowChoice?.startsWith("Command prefix:")) {
              addSafeCommand(prefixPattern);
              return;
            }

            return {
              block: true,
              reason: `User cancelled whitelist update for ${event.toolName}.`,
            };
          }

          if (choice === "Explain") {
            return {
              block: true,
              reason: `User requested an explanation before approving ${event.toolName}. Explain why this tool call is needed, what it will do, and what the relevant risks are. If it is still needed, request the tool again after explaining. Requested tool summary: ${details}`,
            };
          }

          if (choice === "Reject with reason") {
            const reason = await ctx.ui.input("Reason for rejection", "Tell the assistant what to do differently...");
            return {
              block: true,
              reason: reason?.trim()
                ? `User denied ${event.toolName}: ${reason.trim()}`
                : `User denied ${event.toolName}.`,
            };
          }

          return {
            block: true,
            reason: `User denied ${event.toolName}.`,
          };
        }
      } finally {
        unsubscribeInput();
        ctx.ui.setWidget("permission-gate", undefined);
      }
    });
  });
}
