/**
 * A reminder's text without markup, for a place that shows plain text, such as an external calendar.
 *
 * Export:
 * - `reminderPlainText`: links keep their address, files become «📎 подпись», list items get a bullet, and the
 *   bot's own aside directives and empty lines go away.
 */
import type { Nodes } from "mdast";

import { readMarkdownTree } from "../markdown-syntax.js";
import { stripTelegramAsideDirectives } from "../telegram-authored-split.js";

function inlineText(node: Nodes): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
      return node.value;
    case "break":
      return "\n";
    case "image":
      return `📎 ${node.alt?.trim() || "файл"}`;
    case "link": {
      const label = node.children.map(inlineText).join("");
      return label === node.url || label === "" ? node.url : `${label} (${node.url})`;
    }
    case "html":
      return "";
    default:
      return "children" in node ? (node.children as Nodes[]).map(inlineText).join("") : "";
  }
}

function blockLines(node: Nodes): string[] {
  if (node.type === "list") {
    return node.children.flatMap((item) => blockLines(item).map((line, index) => index === 0 ? `• ${line}` : line));
  }
  if (node.type === "listItem" || node.type === "blockquote") {
    return node.children.flatMap(blockLines);
  }
  if (node.type === "thematicBreak") return [];
  return inlineText(node).split("\n");
}

export function reminderPlainText(content: string): string {
  const tree = readMarkdownTree(stripTelegramAsideDirectives(content));
  return tree.children
    .flatMap(blockLines)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}
