import { spawn } from "node:child_process"
import { assertTmuxConfigTarget, validateTmuxBackendConfig } from "./config"
import type { CommandRunner, DetectMuxBackendOptions, MuxBackend, SessionHistoryTarget, ShellRcMode } from "./types"

/** 执行复用器命令时不经过宿主 shell。 */
export function createCommandRunner(): CommandRunner {
  return (executable, args, { cwd, env, signal, timeoutMs } = {}) => new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env, signal, timeout: timeoutMs, killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
    let error: Error | undefined
    child.once("error", (cause) => { error = cause })
    child.once("close", (exitCode, exitSignal) => {
      if (error) reject(error)
      else resolve({ exitCode, stdout, stderr, signal: exitSignal ?? undefined })
    })
  })
}

export async function detectMuxBackend({
  runner = createCommandRunner(), platform = process.platform, preferred, socketName, tmuxConfig,
}: DetectMuxBackendOptions = {}): Promise<MuxBackend | null> {
  const fallback = platform === "win32" ? ["psmux", "tmux"] as const : ["tmux", "psmux"] as const
  const configured = tmuxConfig === undefined ? undefined : { kind: "tmux" as const, executable: "tmux", platform, socketName, tmuxConfig }
  if (configured) await validateTmuxBackendConfig(configured)
  const kinds = configured ? ["tmux"] as const
    : preferred ? [preferred, ...fallback.filter((kind) => kind !== preferred)] : fallback
  for (const kind of kinds) {
    try {
      if ((await runner(kind, ["-V"], { timeoutMs: 2_000 })).exitCode === 0) {
        return configured ?? { kind, executable: kind, platform, socketName }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "EACCES") throw error
    }
  }
  return null
}

export function quotePosixShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function zdotForwardLines(name: string): string {
  return [
    '__oc_mux_wrap_zdot="${ZDOTDIR:-}"',
    'if [ -n "${__OC_MUX_ORIG_ZDOTDIR:-}" ]; then export ZDOTDIR="$__OC_MUX_ORIG_ZDOTDIR"; else unset ZDOTDIR; fi',
    `[ -r "\${ZDOTDIR:-$HOME}/${name}" ] && source "\${ZDOTDIR:-$HOME}/${name}"`,
    'if [ -n "${ZDOTDIR:-}" ] && [ "$ZDOTDIR" != "$__oc_mux_wrap_zdot" ]; then export __OC_MUX_ORIG_ZDOTDIR="$ZDOTDIR"; fi',
    'export ZDOTDIR="$__oc_mux_wrap_zdot"',
    'unset __oc_mux_wrap_zdot',
  ].join("\n") + "\n"
}

function zshRcLines(zshHistoryFile?: string, shellRcMode: ShellRcMode = "user"): string[] {
  const isolate = zshHistoryFile ? [
    'typeset +x HISTFILE 2>/dev/null',
    `HISTFILE=${quotePosixShell(zshHistoryFile)}`,
    '(( HISTSIZE > 0 )) || HISTSIZE=1000',
    '(( SAVEHIST > 0 )) || SAVEHIST="$HISTSIZE"',
    '[[ -o share_history ]] || setopt INC_APPEND_HISTORY 2>/dev/null',
  ] : [
    'unset HISTFILE',
    'SAVEHIST=0',
    'unsetopt SHARE_HISTORY INC_APPEND_HISTORY INC_APPEND_HISTORY_TIME APPEND_HISTORY 2>/dev/null',
  ]
  // minimal 模式跳过用户 .zshrc，避免 p10k/nvm 等重型插件在驻留 pane 中常驻额外子进程。
  const userRc = shellRcMode === "minimal"
    ? ["PS1='%n@%m:%~%# '"]
    : ['[ -r "${ZDOTDIR:-$HOME}/.zshrc" ] && source "${ZDOTDIR:-$HOME}/.zshrc"']
  return [
    'export OPENCODE_MUX=1',
    'if [ -n "${__OC_MUX_ORIG_ZDOTDIR:-}" ]; then export ZDOTDIR="$__OC_MUX_ORIG_ZDOTDIR"; else unset ZDOTDIR; fi',
    'unset __OC_MUX_ORIG_ZDOTDIR',
    ...userRc,
    ...isolate,
    '__oc_mux_inject_history() {',
    '  precmd_functions=(${precmd_functions:#__oc_mux_inject_history})',
    '  unfunction __oc_mux_inject_history 2>/dev/null',
    '  if [ -n "${__OC_HIST_DIR:-}" ]; then rm -rf "$__OC_HIST_DIR"; unset __OC_HIST_DIR; fi',
    '  if [ -n "${__OC_HIST_CMD:-}" ]; then',
    '    print -s -- "$__OC_HIST_CMD"',
    ...(zshHistoryFile ? ['    if [ -n "${HISTFILE:-}" ]; then fc -AI 2>/dev/null; fi'] : []),
    '    unset __OC_HIST_CMD',
    '  fi',
    '}',
    'if [ -n "${__OC_HIST_CMD:-}" ] || [ -n "${__OC_HIST_DIR:-}" ]; then precmd_functions+=(__oc_mux_inject_history); fi',
  ]
}

/** 生成隔离 zsh 历史并透传用户原始 ZDOTDIR 配置的 rc 文件内容。 */
export function zshHistoryRcFiles(
  zshHistoryFile?: string,
  shellRcMode: ShellRcMode = "user",
): Record<".zshenv" | ".zprofile" | ".zshrc" | ".zlogin" | ".zlogout", string> {
  return {
    ".zshenv": zdotForwardLines(".zshenv"),
    ".zprofile": zdotForwardLines(".zprofile"),
    ".zshrc": `${zshRcLines(zshHistoryFile, shellRcMode).join("\n")}\n`,
    ".zlogin": zdotForwardLines(".zlogin"),
    ".zlogout": zdotForwardLines(".zlogout"),
  }
}

function bashRcLines(bashHistoryFile?: string): string[] {
  const isolate = bashHistoryFile ? [
    `export HISTFILE=${quotePosixShell(bashHistoryFile)}`,
    'HISTSIZE=${HISTSIZE:-1000}',
    'HISTFILESIZE=${HISTFILESIZE:-1000}',
    'shopt -s histappend 2>/dev/null',
    'history -r "$HISTFILE" 2>/dev/null',
  ] : [
    'unset HISTFILE',
    'HISTFILESIZE=0',
  ]
  return [
    '[ -r /etc/bash.bashrc ] && . /etc/bash.bashrc',
    '[ -r "${HOME}/.bashrc" ] && . "${HOME}/.bashrc"',
    ...isolate,
    '__oc_mux_inject_history() {',
    '  if [ -n "${__OC_HIST_CMD:-}" ]; then',
    '    history -s -- "$__OC_HIST_CMD"',
    ...(bashHistoryFile ? ['    history -a "$HISTFILE" 2>/dev/null'] : []),
    '    unset __OC_HIST_CMD',
    '  fi',
    '  if [ -n "${__OC_HIST_DIR:-}" ]; then rm -rf "$__OC_HIST_DIR"; unset __OC_HIST_DIR; fi',
    '  unset -f __oc_mux_inject_history',
    '}',
    'if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then',
    '  PROMPT_COMMAND+=(__oc_mux_inject_history)',
    'else',
    '  __OC_PC="${PROMPT_COMMAND:-}"',
    '  PROMPT_COMMAND="__oc_mux_inject_history${__OC_PC:+;$__OC_PC}"',
    'fi',
  ]
}

/**
 * 命令在非交互 shell 中执行完后，exec 交互 shell 供人工接管。
 * 通过临时 rc / 会话级 ZDOTDIR 在交互 shell 启动末尾注入刚执行的命令，
 * 并将 HISTFILE 隔离在会话内（未指定会话目录时禁用 HISTFILE 持久化），
 * 避免污染宿主全局 shell 历史。其他 shell 走原有 fallback。
 */
function interactiveShellWithHistory(
  command: string,
  sessionHistory?: SessionHistoryTarget,
  shellRcMode: ShellRcMode = "user",
): string {
  const tmpDir = '"${TMPDIR:-/tmp}/oc-mux-hist.XXXXXX"'
  const writeBashRc = `printf '%s\\n' ${bashRcLines(sessionHistory?.bashHistoryFile).map(quotePosixShell).join(" ")} > "$__oc_tmp/bashrc"`
  let zshBranch: string
  if (sessionHistory) {
    const zshDir = quotePosixShell(sessionHistory.zshDir)
    zshBranch = `zsh) if [ -d ${zshDir} ]; then if [ -n "\${ZDOTDIR:-}" ] && [ "$ZDOTDIR" != ${zshDir} ]; then export __OC_MUX_ORIG_ZDOTDIR="$ZDOTDIR"; fi; __OC_HIST_CMD="$__oc_hist_cmd" ZDOTDIR=${zshDir} exec "$__oc_shell" -i; fi ;;`
  } else {
    const writeZshRc = Object.entries(zshHistoryRcFiles(undefined, shellRcMode)).map(([file, content]) =>
      `printf '%s' ${quotePosixShell(content)} > "$__oc_tmp/${file}"`,
    ).join("; ")
    zshBranch = `zsh) if __oc_tmp=$(mktemp -d ${tmpDir}); then ${writeZshRc}; if [ -n "\${ZDOTDIR:-}" ]; then export __OC_MUX_ORIG_ZDOTDIR="$ZDOTDIR"; fi; __OC_HIST_DIR="$__oc_tmp" __OC_HIST_CMD="$__oc_hist_cmd" ZDOTDIR="$__oc_tmp" exec "$__oc_shell" -i; fi ;;`
  }
  return [
    `__oc_hist_cmd=${quotePosixShell(command)};`,
    '__oc_shell=${SHELL:-};',
    'case ${__oc_shell##*/} in',
    zshBranch,
    `bash) if __oc_tmp=$(mktemp -d ${tmpDir}); then ${writeBashRc}; __OC_HIST_DIR="$__oc_tmp" __OC_HIST_CMD="$__oc_hist_cmd" exec "$__oc_shell" --rcfile "$__oc_tmp/bashrc" -i; fi ;;`,
    'esac;',
    'if [ -n "$__oc_shell" ] && [ -x "$__oc_shell" ]; then exec "$__oc_shell" -i;',
    'elif [ -x /bin/bash ]; then exec /bin/bash -i; else exec /bin/sh -i; fi',
  ].join(" ")
}

export function muxCommandArgs(backend: MuxBackend, args: readonly string[]): string[] {
  const socket = backend.socketName ? ["-L", backend.socketName] : []
  // tmux 仅在启动 server 时处理 -f；不要给 attach 或其他命令传宿主配置。
  if (args[0] === "new-session" && backend.tmuxConfig !== undefined) {
    assertTmuxConfigTarget(backend)
    return [...socket, "-f", backend.tmuxConfig, ...args]
  }
  return [...socket, ...args]
}

function useCmd(backend: MuxBackend): boolean {
  return (backend.platform ?? process.platform) === "win32" || backend.kind === "psmux"
}

/** Windows/psmux 沿用原有的命令包装和按键设置。 */
export function supportsPosixMuxFeatures(backend: MuxBackend): boolean {
  return !useCmd(backend)
}

/** 引用 cmd.exe 中的单个参数。拒绝无法安全内联的字符串。 */
export function quoteCmdArg(value: string): string {
  if (/["%\r\n\0]/.test(value)) throw new Error("Unsupported character in cmd.exe argument")
  return `"${value.replace(/\\+$/, "$&$&")}"`
}

/** 构造 pane 的 argv，避免由 tmux 额外解释用户命令。 */
export function wrapShellCommand(
  backend: MuxBackend,
  command: string,
  channel?: string,
  exitFilePrefix?: string,
  sessionHistory?: SessionHistoryTarget,
  shellRcMode: ShellRcMode = "user",
  run?: { id: string; retainShell: boolean },
): string[] {
  // A trailing semicolon in an argv forwarded to tmux is a tmux command separator.
  const direct = command.endsWith(";") ? `${command}${useCmd(backend) ? " " : "\n"}` : command
  const executable = backend.executable ?? backend.kind
  if (exitFilePrefix && supportsPosixMuxFeatures(backend)) {
    const signal = channel
      ? `${[executable, ...muxCommandArgs(backend, ["wait-for", "-S", channel])].map(quotePosixShell).join(" ")} 2>/dev/null; `
      : ""
    return ["sh", "-lc",
      // 外层捕获 Ctrl+C，内层仍按原样执行用户命令并返回退出码。
      `__oc_interrupted=0; trap '__oc_interrupted=1' INT; sh -lc ${quotePosixShell(command)}; __rc=$?; `
      + `__oc_exit=${quotePosixShell(exitFilePrefix)}$$.txt; `
      + 'if __oc_tmp=$(mktemp "${__oc_exit}.XXXXXX"); then '
      + `if ! { { printf '%s\\n' "$__rc"; ${run ? `printf '%s %s\\n' ${quotePosixShell(run.id)} "$__oc_interrupted"; ` : ""}} > "$__oc_tmp" && mv -f "$__oc_tmp" "$__oc_exit"; }; then rm -f "$__oc_tmp"; fi; fi; `
      + signal
      + (run && !run.retainShell ? 'exit "$__rc"' : interactiveShellWithHistory(command, sessionHistory, shellRcMode))]
  }
  if (!channel) return useCmd(backend) ? ["cmd.exe", "/d", "/c", direct] : ["sh", "-lc", direct]
  const args = muxCommandArgs(backend, ["wait-for", "-S", channel])
  if (useCmd(backend)) {
    // Nested cmd would expand these characters before the original task sees them.
    // Run such scripts directly and let the manager discover the exit by polling.
    if (/["%!^\r\n]/.test(command) || [executable, ...args].some((arg) => /["%!\r\n\0]/.test(arg))) {
      return ["cmd.exe", "/d", "/c", direct]
    }
    const signal = [executable, ...args].map(quoteCmdArg).join(" ")
    // 内层 cmd 运行任务；外层在发送通知之前记录任务原始退出码。
    return ["cmd.exe", "/d", "/v:on", "/c",
      `cmd.exe /d /v:off /s /c "${command}" & set "__oc_rc=!errorlevel!" & ${signal} & exit /b !__oc_rc!`]
  }
  const signal = [executable, ...args].map(quotePosixShell).join(" ")
  return ["sh", "-lc", `sh -lc ${quotePosixShell(command)}; __rc=$?; ${signal}; exit "$__rc"`]
}

export function buildAttachCommand(backend: MuxBackend, sessionName: string): string {
  const executable = backend.executable ?? backend.kind
  const args = muxCommandArgs(backend, ["attach-session", "-t", `=${sessionName}`])
  if (useCmd(backend)) {
    // cmd strips the leading quote of a /c string unless the entire command is wrapped.
    return `cmd.exe /d /v:off /s /c "${[executable, ...args].map(quoteCmdArg).join(" ")}"`
  }
  return [executable, ...args].map(quotePosixShell).join(" ")
}

/** 移除 CSI、OSC 等常见终端转义序列。 */
export function stripAnsi(text: string): string {
  return text
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-_]/g, "")
}
