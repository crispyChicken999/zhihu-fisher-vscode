import * as vscode from "vscode";
import { AuthorWebviewManager } from "../zhihu/author";
import { extractAuthorToken } from "../zhihu/author/api";

/**
 * 注册作者主页相关命令
 */
export function registerAuthorCommands(): vscode.Disposable[] {
  const commands: vscode.Disposable[] = [];

  // 在插件内打开作者主页
  const openAuthorPage = vscode.commands.registerCommand(
    "zhihu-fisher.openAuthorPage",
    async (input?: string) => {
      let target = typeof input === "string" ? input.trim() : "";

      if (!target) {
        target =
          (await vscode.window.showInputBox({
            title: "打开作者主页",
            prompt: "粘贴作者主页链接（也可以直接输作者的 token）",
            placeHolder: "https://www.zhihu.com/people/xxx",
            ignoreFocusOut: true,
          })) || "";
      }

      if (!target) {
        return;
      }

      const token = extractAuthorToken(target);
      if (!token) {
        vscode.window.showErrorMessage("没法识别作者主页链接");
        return;
      }

      await AuthorWebviewManager.open(token);
    },
  );
  commands.push(openAuthorPage);

  return commands;
}
