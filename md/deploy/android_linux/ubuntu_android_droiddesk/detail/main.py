from __future__ import annotations

from datetime import datetime
from dataclasses import dataclass
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, PlainTextResponse, RedirectResponse
import html
import os
import shlex
import signal
import subprocess
import threading
from urllib.parse import quote

app = FastAPI()

# 面板自身版本号：改完 main.py 记得同步 /opt/toonflow/panel/main.py，
# 首页会显示它，用来确认线上跑的是不是新代码。
PANEL_VERSION = "V 1.1.0"

# 可选的简单访问口令：设置环境变量 PANEL_TOKEN 后，
# 打开管理页需要带 ?token=xxx，且所有操作按钮都会校验。
# 不设置则不启用鉴权（内网自用场景）。
PANEL_TOKEN = os.environ.get("PANEL_TOKEN", "").strip()

APP_NAME = os.environ.get("PANEL_APP_NAME", "toonflow-game").strip() or "toonflow-game"
APP_DIR = os.environ.get("PANEL_APP_DIR",
                         "/opt/toonflow/toonflow-game-app").strip() or "/opt/toonflow/toonflow-game-app"
APP_PORT = int(os.environ.get("PANEL_APP_PORT", "60002").strip() or "60002")
WEB_PORT = int(os.environ.get("PANEL_WEB_PORT", "8088").strip() or "8088")
WEB_SOURCE_DIR = f"{APP_DIR}/scripts/web"
WEB_PUBLISH_DIR = os.environ.get("PANEL_WEB_PUBLISH_DIR", "/var/www/toonflow").strip() or "/var/www/toonflow"
WEB_PROJECT_DIR = os.environ.get("PANEL_WEB_PROJECT_DIR", "").strip()
APP_LOG_DIR = (os.environ.get("PANEL_APP_DIR_LOG", "/data/toonflow/logs").strip()
               or "/data/toonflow/logs")

# 部署日志：后台任务实时写这个文件，页面轮询读取，避免"卡住时一条日志都没有"。
DEPLOY_LOG_FILE = (os.environ.get("PANEL_DEPLOY_LOG", "/opt/toonflow/panel/logs/deploy.log").strip()
                   or "/opt/toonflow/panel/logs/deploy.log")
# 单条子命令超时（秒）。0 表示不限制。
DEPLOY_STEP_TIMEOUT = int(os.environ.get("PANEL_DEPLOY_STEP_TIMEOUT", "1800").strip() or "1800")
# 整个部署任务最长运行时间（秒），超时后进程会被 kill 并标记失败。
DEPLOY_TOTAL_TIMEOUT = int(os.environ.get("PANEL_DEPLOY_TOTAL_TIMEOUT", "3600").strip() or "3600")

# 部署任务状态：同一时间只允许一个部署任务，避免连点并发构建。
_DEPLOY_LOCK = threading.Lock()
DEPLOY_JOB: dict = {
    "running": False,
    "title": "",
    "started_at": "",
    "finished_at": "",
    "ok": None,       # None=进行中/未跑, True=成功, False=失败
    "message": "",
    "log_file": DEPLOY_LOG_FILE,
}

if not WEB_PROJECT_DIR:
    WEB_PROJECT_DIR = "/opt/toonflow/Toonflow-game-web"
WEB_BUILD_NODE_OPTIONS = os.environ.get("PANEL_WEB_BUILD_NODE_OPTIONS",
                                        "--max-old-space-size=512").strip() or "--max-old-space-size=512"
RESTART_OR_START_APP_CMD = (
    "set -e; "
    f"cd {shlex.quote(APP_DIR)} && "
    f"if tower-pm2 describe {shlex.quote(APP_NAME)} >/dev/null 2>&1; then "
    f"  NODE_ENV=local tower-pm2 restart {shlex.quote(APP_NAME)} --update-env 2>&1; "
    "else "
    f"  NODE_ENV=local tower-pm2 start build/app.js --name {shlex.quote(APP_NAME)} --update-env 2>&1; "
    "fi && "
    "tower-pm2 save 2>&1"
)
FASTET_RESTART_OR_START_APP_CMD = (
    "set -e; "
    f"cd {shlex.quote(APP_DIR)} && "
    f"NODE_ENV=local tower-pm2 restart {shlex.quote(APP_NAME)} --update-env 2>&1; "
    "tower-pm2 save 2>&1;"
)
LAST_ACTION_LOG = "暂无操作记录"


def _is_systemd() -> bool:
    """检测当前环境是否使用 systemd（proot/termux 无 systemd）"""
    return os.path.exists("/run/systemd/system")


def _nginx_reload_cmd() -> str:
    """返回适合当前环境的 nginx 重启命令"""
    if _is_systemd():
        return "droiddesk-tower nginx reload && droiddesk-tower nginx restart"
    # proot / 无 systemd 环境：直接 kill + 启动
    return "pkill nginx 2>/dev/null; nginx"


def _nginx_status_cmd() -> str:
    """返回适合当前环境的 nginx 状态查询命令"""
    if _is_systemd():
        return "droiddesk-tower nginx status --no-pager 2>&1 || true"
    # 无 systemd：检查 nginx 进程是否存在
    return 'pgrep -a nginx || echo "nginx 未运行"'


def get_app_logs(lines: int = 2000) -> str:
    """获取后端应用日志最新N行"""
    today_log = f"{APP_LOG_DIR}/app-{datetime.now().strftime('%Y-%m-%d')}.log"
    if os.path.exists(today_log):
        log_file = today_log
    else:
        # 尝试找最近的日志文件
        try:
            all_logs = sorted([f for f in os.listdir(APP_LOG_DIR) if f.startswith("app-") and f.endswith(".log")])
            log_file = f"{APP_LOG_DIR}/{all_logs[-1]}" if all_logs else None
        except:
            log_file = None

    if not log_file:
        return f"日志文件不存在：{today_log}"

    try:
        with open(log_file, 'r', encoding='utf-8', errors='ignore') as f:
            all_lines = f.readlines()
        return ''.join(all_lines[-lines:])
    except Exception as e:
        return f"读取日志失败：{str(e)}"


def clear_app_logs() -> str:
    """清空后端应用日志（只清空今天的日志）"""
    today_log = f"{APP_LOG_DIR}/app-{datetime.now().strftime('%Y-%m-%d')}.log"
    if not os.path.exists(today_log):
        return f"日志文件不存在：{today_log}"
    try:
        with open(today_log, 'w', encoding='utf-8') as f:
            f.write("")
        return "已清空今日日志"
    except Exception as e:
        return f"清空失败：{str(e)}"


def get_tower_pm2_logs(lines: int = 500) -> str:
    """获取tower-pm2进程日志"""
    result = run(f"tower-pm2 logs {shlex.quote(APP_NAME)} --nostream --lines {lines} 2>&1")
    return result


def clear_tower_pm2_logs() -> str:
    """清空tower-pm2进程日志"""
    return run(f"tower-pm2 flush {shlex.quote(APP_NAME)} 2>&1")


@dataclass
class CommandResult:
    output: str
    returncode: int

    @property
    def ok(self) -> bool:
        return self.returncode == 0


def _child_env() -> dict:
    """子进程环境：关掉一切会「等输入」的交互行为。

    面板由 droiddesk-tower 拉起，通常没有可用 stdin。git 弹凭证提示、
    yarn 交互式询问都会变成永久挂起 —— 这就是「点完没反应」的典型成因。
    """
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"   # git 缺凭证直接失败，不等输入
    env["GIT_ASKPASS"] = "echo"        # 同上，兜住 GUI/askpass 路径
    env["SSH_ASKPASS"] = "echo"
    env["CI"] = "1"                    # yarn/npm 走非交互模式
    env["YARN_ENABLE_IMMUTABLE_INSTALLS"] = env.get("YARN_ENABLE_IMMUTABLE_INSTALLS", "0")
    return env


def _kill_process_tree(process: subprocess.Popen) -> None:
    """杀掉整棵子进程树。

    shell=True 时 subprocess.run 超时只会 kill 掉 shell 本身，孙进程（yarn/node/git）
    会变成孤儿并继续持有 stdout 管道，导致 communicate() 依然阻塞 —— 超时形同虚设。
    所以这里按进程组整组杀掉。
    """
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)],
                           capture_output=True, stdin=subprocess.DEVNULL)
        else:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except Exception:  # noqa: BLE001 - 兜底：至少杀掉直接子进程
        try:
            process.kill()
        except Exception:  # noqa: BLE001
            pass


def run_result(cmd: str, timeout: int | None = None) -> CommandResult:
    """同步执行一条命令。

    相比旧版增加了四道保险，避免永久挂死：
      - stdin=DEVNULL：子进程读不到输入，绝不阻塞等待；
      - start_new_session + killpg：超时后杀掉整棵进程树（见 _kill_process_tree）；
      - timeout：超时后不再阻塞等待管道关闭；
      - GIT_TERMINAL_PROMPT=0 / CI=1：git、yarn 遇到需要交互的场景直接报错退出。
    """
    effective_timeout = timeout if timeout is not None else DEPLOY_STEP_TIMEOUT
    popen_kwargs: dict = dict(
        shell=True,
        text=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
        env=_child_env(),
    )
    if os.name != "nt":
        # 新建进程组，超时时才能整组 kill（Windows 用 taskkill /T 达到同样效果）
        popen_kwargs["start_new_session"] = True

    try:
        process = subprocess.Popen(cmd, **popen_kwargs)
    except Exception as exc:  # noqa: BLE001 - 面板不能因为一条命令崩掉
        return CommandResult(output=f"[执行异常] {exc}\n{cmd}", returncode=1)

    timed_out = False
    try:
        output, _ = process.communicate(timeout=effective_timeout or None)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_process_tree(process)
        try:
            # 进程树已杀，管道随之关闭；再给一点余量收尾，绝不再无限等
            output, _ = process.communicate(timeout=10)
        except Exception:  # noqa: BLE001
            output = ""
    except Exception as exc:  # noqa: BLE001
        _kill_process_tree(process)
        return CommandResult(output=f"[执行异常] {exc}\n{cmd}", returncode=1)

    output = output or ""
    if timed_out:
        return CommandResult(
            output=f"{output}\n[超时] 命令超过 {effective_timeout} 秒未结束，已终止整棵进程树。\n{cmd}",
            returncode=124,
        )
    return CommandResult(output=output, returncode=process.returncode)


def run(cmd: str, timeout: int | None = None) -> str:
    return run_result(cmd, timeout=timeout).output


def run_in_repo(cmd: str) -> str:
    return run(f"cd {shlex.quote(APP_DIR)} && {cmd}")


# ====================== 部署任务：实时日志 + 后台执行 ======================

def _deploy_log_dir() -> str:
    return os.path.dirname(DEPLOY_LOG_FILE) or "."


def deploy_log_append(text: str) -> None:
    """把一段文本追加到部署日志（失败只吞异常，不能影响部署本身）。"""
    try:
        os.makedirs(_deploy_log_dir(), exist_ok=True)
        with open(DEPLOY_LOG_FILE, "a", encoding="utf-8", errors="replace") as f:
            f.write(text)
            f.flush()
    except Exception:  # noqa: BLE001
        pass


def deploy_log_reset(title: str) -> None:
    """清空并写日志头。"""
    try:
        os.makedirs(_deploy_log_dir(), exist_ok=True)
        with open(DEPLOY_LOG_FILE, "w", encoding="utf-8", errors="replace") as f:
            f.write(f"===== {title} @ {datetime.now().strftime('%Y-%m-%d %H:%M:%S')} =====\n")
            f.flush()
    except Exception:  # noqa: BLE001
        pass


def deploy_log_tail(lines: int = 400) -> str:
    try:
        if not os.path.exists(DEPLOY_LOG_FILE):
            return "暂无部署日志"
        with open(DEPLOY_LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
            return "".join(f.readlines()[-lines:])
    except Exception as exc:  # noqa: BLE001
        return f"读取部署日志失败：{exc}"


def _log_step(title: str, result: CommandResult) -> None:
    status = "OK" if result.ok else f"FAIL({result.returncode})"
    deploy_log_append(f"\n----- [{status}] {title} -----\n{result.output.strip() or '(无输出)'}\n")


def _job_finish(ok: bool, message: str) -> None:
    DEPLOY_JOB["running"] = False
    DEPLOY_JOB["ok"] = ok
    DEPLOY_JOB["message"] = message
    DEPLOY_JOB["finished_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    deploy_log_append(f"\n===== {'成功' if ok else '失败'}：{message} "
                      f"@ {DEPLOY_JOB['finished_at']} =====\n")
    set_last_action_log(DEPLOY_JOB["title"], f"{message}\n\n完整日志：{DEPLOY_LOG_FILE}")


def _job_guard(title: str, body) -> None:
    """在后台线程里跑部署步骤；任何异常都落日志，绝不让线程静默死掉。"""
    deadline = datetime.now().timestamp() + DEPLOY_TOTAL_TIMEOUT
    try:
        body(deadline)
    except Exception as exc:  # noqa: BLE001
        _job_finish(False, f"部署过程异常：{exc}")


def _remaining(deadline: float) -> int:
    """剩余总时间（秒），至少 1 秒；超时则抛错让任务快速失败。"""
    left = int(deadline - datetime.now().timestamp())
    if left <= 0:
        raise TimeoutError(f"部署总时长超过 {DEPLOY_TOTAL_TIMEOUT} 秒，已中止")
    return left


def start_deploy_job(title: str, steps: list[tuple[str, callable]]) -> bool:
    """启动后台部署任务。

    steps: [(步骤名, 执行函数 -> CommandResult)]
    任一步 returncode != 0 即中止并标记失败，不再继续后面的步骤。
    返回 False 表示已有任务在跑。
    """
    if not _DEPLOY_LOCK.acquire(blocking=False):
        return False
    if DEPLOY_JOB["running"]:
        _DEPLOY_LOCK.release()
        return False

    DEPLOY_JOB.update({
        "running": True,
        "title": title,
        "started_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "finished_at": "",
        "ok": None,
        "message": "进行中…",
    })
    deploy_log_reset(title)
    deploy_log_append(f"共 {len(steps)} 步，总超时 {DEPLOY_TOTAL_TIMEOUT}s，单步超时 {DEPLOY_STEP_TIMEOUT}s\n")

    def body(deadline: float) -> None:
        for index, (step_title, step_fn) in enumerate(steps, start=1):
            deploy_log_append(f"\n>>> [{index}/{len(steps)}] {step_title} …\n")
            result = step_fn(_remaining(deadline))
            _log_step(step_title, result)
            if not result.ok:
                _job_finish(False, f"第 {index} 步「{step_title}」失败（退出码 {result.returncode}）")
                return
        _job_finish(True, f"{title} 完成")

    def runner() -> None:
        try:
            _job_guard(title, body)
        finally:
            DEPLOY_JOB["running"] = False
            try:
                _DEPLOY_LOCK.release()
            except RuntimeError:
                pass

    threading.Thread(target=runner, name=f"deploy-{title}", daemon=True).start()
    return True


def build_web_project_command() -> str:
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    safe_output_dir = shlex.quote(WEB_SOURCE_DIR)
    safe_node_options = shlex.quote(WEB_BUILD_NODE_OPTIONS)
    return (
        "set -e; "
        f'echo "[deploy] 清理旧缓存..." && '
        f"cd {safe_dir} && "
        # ========== 修复：彻底删除旧构建文件，解决Web旧代码问题 ==========
        "rm -rf node_modules dist .cache && "
        'current_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" && '
        "git fetch origin --prune 2>&1 && "
        'git pull --ff-only origin "$current_branch" 2>&1 && '
        "yarn cache clean && "
        "yarn install --frozen-lockfile --ignore-engines 2>&1 && "
        f"export NODE_OPTIONS={safe_node_options} && "
        "yarn build 2>&1 && "
        f"rm -rf {safe_output_dir} && "
        f"mkdir -p {safe_output_dir} && "
        f"rsync -rlt --no-perms --delete dist/ {safe_output_dir}/ 2>&1"
    )


def build_faster_web_project_command() -> str:
    """轻量Web构建：不删 node_modules/.cache，直接 install + build + 同步产物。"""
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    safe_output_dir = shlex.quote(WEB_SOURCE_DIR)
    safe_node_options = shlex.quote(WEB_BUILD_NODE_OPTIONS)
    return (
        "set -e; "
        f'echo "[deploy] 轻量构建Web（保留缓存）..." && '
        f"cd {safe_dir} && "
        "yarn install --frozen-lockfile --ignore-engines 2>&1 && "
        f"export NODE_OPTIONS={safe_node_options} && "
        "yarn build 2>&1 && "
        f"rsync -rlt --no-perms --delete dist/ {safe_output_dir}/ 2>&1"
    )


def build_app_project_command() -> str:
    safe_dir = shlex.quote(APP_DIR)
    return (
        "set -e; "
        f'echo "[deploy] 清理旧构建产物..." && '
        f"cd {safe_dir} && "
        # ========== 修复：强制删除旧build文件夹，解决后端旧代码问题 ==========
        "rm -rf build && "
        # 注意：不要 rm package-lock.json —— 它被 git 跟踪，删掉会让工作区变脏，
        # 之后 git pull --ff-only 只要远端动过该文件就直接失败；而且 yarn 只看 yarn.lock。
        "yarn install --frozen-lockfile --ignore-engines 2>&1 && "
        "NODE_ENV=prod PREFER_PROCESS_ENV=1 yarn build 2>&1"
    )

def build_faster_app_project_command() -> str:
    safe_dir = shlex.quote(APP_DIR)
    return (
        "set -e; "
        f'echo "[deploy] 轻量构建后端（保留 build / node_modules 缓存）..." && '
        f"cd {safe_dir} && "
        "yarn install --frozen-lockfile --ignore-engines 2>&1 && "
        "NODE_ENV=prod PREFER_PROCESS_ENV=1 yarn build 2>&1"
    )


# ---- 部署步骤（返回 CommandResult，供后台任务逐步校验退出码） ----

def _step_git_pull_app(timeout: int) -> CommandResult:
    """轻量同步后端代码：只允许快进，失败即停（不再带着旧代码继续构建）。"""
    safe_dir = shlex.quote(APP_DIR)
    branch = run(f"cd {safe_dir} && git rev-parse --abbrev-ref HEAD 2>&1", timeout=60).strip()
    if not branch or branch == "HEAD" or "\n" in branch:
        return CommandResult(output=f"无法识别当前分支：{branch or '(空)'}", returncode=1)
    return run_result(
        "set -e; "
        f"cd {safe_dir} && "
        f'echo "[deploy] pull --ff-only 同步分支：{branch}" && '
        f"git pull --ff-only origin {shlex.quote(branch)} 2>&1",
        timeout=timeout,
    )


def _step_build_faster_app(timeout: int) -> CommandResult:
    return run_result(build_faster_app_project_command(), timeout=timeout)


def _step_build_app(timeout: int) -> CommandResult:
    return run_result(build_app_project_command(), timeout=timeout)


def _step_force_sync_app(timeout: int) -> CommandResult:
    safe_dir = shlex.quote(APP_DIR)
    branch = run(f"cd {safe_dir} && git rev-parse --abbrev-ref HEAD 2>&1", timeout=60).strip()
    if not branch or branch == "HEAD" or "\n" in branch:
        return CommandResult(output=f"无法识别当前分支：{branch or '(空)'}", returncode=1)
    return run_result(
        "set -e; "
        f"cd {safe_dir} && "
        f'echo "[deploy] 强制同步分支：{branch}" && '
        "git fetch origin --prune 2>&1 && "
        f"git reset --hard origin/{shlex.quote(branch)} 2>&1 && "
        "git clean -fd 2>&1",
        timeout=timeout,
    )


def _step_restart_app(timeout: int) -> CommandResult:
    return run_result(RESTART_OR_START_APP_CMD, timeout=timeout)


def _step_faster_restart_app(timeout: int) -> CommandResult:
    return run_result(FASTET_RESTART_OR_START_APP_CMD, timeout=timeout)


# ---- Web 侧命令（同样做成可逐步校验的字符串） ----

def _force_sync_web_cmd() -> str:
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    return (
        "set -e; "
        f"cd {safe_dir} && "
        'current_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" && '
        'if [ -z "$current_branch" ] || [ "$current_branch" = "HEAD" ]; then '
        '  echo "无法识别当前分支，已取消。"; exit 1; fi && '
        f'echo "[deploy] 强制同步分支：$current_branch" && '
        "git fetch origin --prune 2>&1 && "
        'git reset --hard "origin/$current_branch" 2>&1 && '
        "git clean -fd 2>&1"
    )


def _faster_sync_web_cmd() -> str:
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    return (
        "set -e; "
        f"cd {safe_dir} && "
        'current_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" && '
        'if [ -z "$current_branch" ] || [ "$current_branch" = "HEAD" ]; then '
        '  echo "无法识别当前分支，已取消。"; exit 1; fi && '
        f'echo "[deploy] pull --ff-only 同步分支：$current_branch" && '
        'git pull --ff-only origin "$current_branch" 2>&1'
    )


def _sync_web_publish_cmd() -> str:
    nginx_reload = _nginx_reload_cmd()
    return (
        "set -e; "
        f"mkdir -p {shlex.quote(WEB_PUBLISH_DIR)} && "
        f"rsync -rlt --no-perms --delete {shlex.quote(WEB_SOURCE_DIR)}/ {shlex.quote(WEB_PUBLISH_DIR)}/ 2>&1 && "
        "if id -u www-data >/dev/null 2>&1; then "
        f"  chown -R www-data:www-data {shlex.quote(WEB_PUBLISH_DIR)}; "
        "fi && "
        f"chmod -R 755 {shlex.quote(WEB_PUBLISH_DIR)} && "
        f"nginx -t 2>&1 && {{ {nginx_reload} 2>&1; }}"
    )


def get_web_branches() -> list[str]:
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    output = run(f"cd {safe_dir} && git branch --list --no-color 2>&1 || true")
    branches = []
    for line in output.splitlines():
        line = line.strip()
        if line.startswith("* "):
            branches.append(line[2:].strip())
        elif line:
            branches.append(line.strip())
    return branches


def get_web_current_branch() -> str:
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    output = run(f"cd {safe_dir} && git rev-parse --abbrev-ref HEAD 2>&1 || true")
    return output.strip() or "unknown"


def set_last_action_log(title: str, output: str) -> None:
    global LAST_ACTION_LOG
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    body = (output or "").strip() or "(无输出)"
    LAST_ACTION_LOG = f"[{timestamp}] {title}\n{body}"


def _deploy_status_text() -> str:
    job = DEPLOY_JOB
    if job["running"]:
        return (f"⏳ 进行中：{job['title']}（开始于 {job['started_at']}）\n"
                f"实时日志：{DEPLOY_LOG_FILE}")
    if job["ok"] is None:
        return "暂无部署任务"
    state = "✅ 成功" if job["ok"] else "❌ 失败"
    return (f"{state}：{job['title']}\n"
            f"开始 {job['started_at']} / 结束 {job['finished_at']}\n"
            f"{job['message']}\n"
            f"完整日志：{DEPLOY_LOG_FILE}")


def qs(token: str = "") -> str:
    """拼查询串：启用 PANEL_TOKEN 时给站内链接自动带上 token。"""
    return f"?token={quote(token)}" if PANEL_TOKEN and token else ""


def auth_ok(request: Request) -> bool:
    """校验请求是否带正确的 token（未配置 PANEL_TOKEN 时始终放行）。"""
    if not PANEL_TOKEN:
        return True
    return request.query_params.get("token") == PANEL_TOKEN


def auth_page(title: str = "需要访问口令") -> HTMLResponse:
    return HTMLResponse(f"""
    <html><head><meta charset="utf-8"><title>{html.escape(title)}</title></head>
    <body style="font-family:system-ui;display:flex;justify-content:center;padding-top:80px">
      <form method="get" action="/" style="border:1px solid #dbe4f0;border-radius:12px;padding:24px">
        <p>请输入访问口令（安装配置里的 PANEL_TOKEN）：</p>
        <input name="token" type="password" style="padding:8px;width:240px">
        <button style="padding:8px 16px" type="submit">进入</button>
      </form>
    </body></html>
    """, status_code=401)


def redirect_home(request: Request) -> RedirectResponse:
    """操作完成后回首页：启用 token 时把 token 带回去，避免被踢回口令页。"""
    token = request.query_params.get("token", "") if PANEL_TOKEN else ""
    return RedirectResponse(f"/{qs(token)}", status_code=303)


def redirect_logs(request: Request, path: str) -> RedirectResponse:
    token = request.query_params.get("token", "") if PANEL_TOKEN else ""
    suffix = f"?token={quote(token)}" if token else ""
    return RedirectResponse(f"{path}{suffix}", status_code=303)


def install_ffmpeg() -> str:
    # 无 systemd 环境（proot/Termux）通常就是 root，直接 apt；
    # 普通 Ubuntu 非 root 时才走 sudo。
    if _is_systemd() and os.geteuid() != 0:
        return run("sudo apt update && sudo apt install -y ffmpeg 2>&1")
    return run("apt update && apt install -y ffmpeg 2>&1")


# ====================== 以下代码无需修改 ======================
def shell_text(text: str) -> str:
    return html.escape(text or "").replace("\n", "<br>")


def detect_tower_pm2_status(tower_pm2_text: str) -> str:
    if APP_NAME not in tower_pm2_text: return "missing"
    if "online" in tower_pm2_text: return "online"
    if "stopped" in tower_pm2_text: return "stopped"
    if "errored" in tower_pm2_text: return "errored"
    return "unknown"


def detect_nginx_running(nginx_text: str) -> bool:
    lowered = nginx_text.lower()
    # systemd 模式：nginx 服务状态
    if "active (running)" in lowered or "nginx is running" in lowered:
        return True
    # proot/无 systemd 模式：pgrep 输出包含 nginx 进程
    if "nginx" in lowered and "未运行" not in lowered:
        return True
    return False


def detect_listening(port_text: str, port: int) -> bool:
    return "listen" in port_text.lower() and f":{port}" in port_text


def detect_http_ok(http_text: str) -> bool:
    return http_text.startswith("HTTP/")


def summarize_app_hint(status: dict) -> str:
    if status["app_listening"] and status["app_http_ok"]:
        return f"app 正在本机 {APP_PORT} 端口提供 HTTP 服务。"
    if status["tower_pm2_state"] == "online" and not status["app_listening"]:
        return f"tower-pm2 进程在线，但 {APP_PORT} 端口未监听。"
    return "未检测到后端服务监听"


def badge(label: str, kind: str) -> str:
    return f'<span class="badge badge-{kind}">{html.escape(label)}</span>'


def detect_action_kind(text: str) -> str:
    lowered = (text or "").lower()
    if any(t in lowered for t in ["fatal:", "error:", "failed"]): return "danger"
    if "up to date" in lowered: return "success"
    return "muted"


def status_card(title: str, summary: str, status_label: str, kind: str) -> str:
    return f"""
    <div class="status-card">
      <div class="status-top">
        <div class="status-title">{html.escape(title)}</div>
        {badge(status_label, kind)}
      </div>
      <div class="status-summary">{html.escape(summary)}</div>
    </div>
    """


def git_info() -> dict:
    current_branch = run_in_repo("git rev-parse --abbrev-ref HEAD 2>&1 || true").strip()
    current_commit = run_in_repo("git rev-parse --short HEAD 2>&1 || true").strip()
    status_short = run_in_repo("git status --short 2>&1 || true")
    return {
        "current_branch": current_branch or "(未知分支)",
        "current_commit": current_commit or "(未知提交)",
        "dirty": bool((status_short or "").strip()),
    }


def service_status() -> dict:
    tower_pm2_list = run("tower-pm2 jlist")
    nginx_status = run(_nginx_status_cmd())
    app_port = run(f"ss -lntp | grep ':{APP_PORT} ' || true")
    app_http = run(f"curl -i -sS --max-time 3 http://127.0.0.1:{APP_PORT}/ || true")
    web_port = run(f"ss -lntp | grep ':{WEB_PORT} ' || true")
    web_http = run(f"curl -I -sS --max-time 3 http://127.0.0.1:{WEB_PORT}/ || true")
    return {
        "tower_pm2_list": tower_pm2_list, "nginx_status": nginx_status,
        "app_port": app_port, "app_http": app_http,
        "web_port": web_port, "web_http": web_http,
        "tower_pm2_state": detect_tower_pm2_status(tower_pm2_list),
        "nginx_running": detect_nginx_running(nginx_status),
        "app_listening": detect_listening(app_port, APP_PORT),
        "app_http_ok": detect_http_ok(app_http),
        "web_listening": detect_listening(web_port, WEB_PORT),
        "web_http_ok": detect_http_ok(web_http),
    }


@app.get("/", response_class=HTMLResponse)
def home(request: Request, token: str = ""):
    if not auth_ok(request):
        return auth_page()
    status = service_status()
    git = git_info()
    web_branches = get_web_branches()
    web_current_branch = get_web_current_branch()
    app_branches = [b.strip().lstrip("* ") for b in run_in_repo("git branch --list").splitlines() if b.strip()]

    tower_pm2_map = {"online": ("运行中", "success"), "stopped": ("已停止", "warn"), "errored": ("异常", "danger"),
               "missing": ("未创建", "muted")}
    tower_pm2_label, tower_pm2_kind = tower_pm2_map.get(status["tower_pm2_state"], ("未知", "warn"))
    nginx_label = "运行中" if status["nginx_running"] else "未运行"
    nginx_kind = "success" if status["nginx_running"] else "danger"
    app_label = "正常" if status["app_http_ok"] else "异常"
    app_kind = "success" if status["app_http_ok"] else "danger"
    web_label = "正常" if status["web_http_ok"] else "异常"
    web_kind = "success" if status["web_http_ok"] else "danger"
    git_label = "有改动" if git["dirty"] else "干净"
    git_kind = "warn" if git["dirty"] else "success"
    action_kind = detect_action_kind(LAST_ACTION_LOG)
    deploy_running = DEPLOY_JOB["running"]
    deploy_disabled = 'disabled title="已有部署任务在运行"' if deploy_running else ''

    return f"""
    <html>
    <head>
      <meta charset="utf-8">
      <title>Toonflow 管理页 {PANEL_VERSION}</title>
      <style>
        :root {{--bg:#f4f7fb;--panel:#fff;--text:#172033;--muted:#60708f;--border:#dbe4f0;--success:#16a34a;--warn:#d97706;--danger:#dc2626;}}
        *{{box-sizing:border-box}}
        body{{margin:0;font-family:system-ui;background:linear-gradient(180deg,#eef4ff 0%,var(--bg) 220px);}}
        .page{{max-width:1200px;margin:0 auto;padding:28px 20px}}
        .hero{{background:linear-gradient(135deg,#102244 0%,#1d4ed8 100%);color:#fff;border-radius:24px;padding:28px;margin-bottom:20px}}
        .status-grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin-bottom:20px}}
        .status-card,.panel{{background:var(--panel);border:1px solid var(--border);border-radius:18px;padding:18px}}
        .status-top{{display:flex;justify-content:space-between;align-items:center}}
        .badge{{padding:6px 10px;border-radius:999px;font-size:12px;font-weight:700}}
        .badge-success{{color:#16a34a;background:#dcfce7}}
        .badge-warn{{color:#d97706;background:#fef3c7}}
        .badge-danger{{color:#dc2626;background:#fee2e2}}
        .badge-muted{{color:#4b5563;background:#e5e7eb}}
        .layout{{display:grid;grid-template-columns:1.2fr 0.8fr;gap:18px}}
        .action{{display:inline-flex;align-items:center;justify-content:center;padding:10px 14px;border-radius:14px;text-decoration:none;font-weight:700;margin:5px}}
        .action.danger{{border:1px solid #fecaca;color:#dc2626;background:#fff5f5}}
        .action.dark{{border:1px solid #1d4ed8;color:#fff;background:#1d4ed8}}
        .action{{border:1px solid #cfe0ff;color:#2563eb;background:#f8fbff}}
        /* 核心修复：布局自适应，双栏自动换行 */
        .layout{{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:1rem;}}
        .action{{display:inline-block;padding:0.6rem 1rem;border-radius:12px;text-decoration:none;font-weight:600;margin:0.3rem;border:1px solid var(--border);}}
        .action-primary{{background:#1d4ed8;color:#fff;border-color:#1d4ed8;}}
        .action-danger{{background:#fff5f5;color:#dc2626;border-color:#fecaca;}}
        .action-default{{background:#f8fbff;color:#2563eb;}}
        pre{{background:#081120;color:#dbeafe;border-radius:16px;padding:1rem;max-height:400px;overflow:auto;font-size:0.8rem;}}
        .notice{{background:#fef3c7;color:#92400e;border:1px solid #fde68a;border-radius:12px;padding:0.8rem 1rem;margin-bottom:0.8rem;font-weight:600;line-height:1.6}}
        button[disabled]{{opacity:.45;cursor:not-allowed}}
        form{{margin:1rem 0;}}
        select{{padding:0.5rem;border-radius:8px;border:1px solid var(--border);margin-right:0.5rem;}}
        button{{cursor:pointer;}}

      </style>
    </head>
    <body>
      <div class="page">
        <div class="hero"><h1>Toonflow 管理页 {PANEL_VERSION}</h1><p>目录：{APP_DIR}<br>端口：后端{APP_PORT} | Web{WEB_PORT}</p></div>
        <div class="status-grid">
          {status_card("tower-pm2进程", f"名称：{APP_NAME}", tower_pm2_label, tower_pm2_kind)}
          {status_card("Nginx", "Web服务", nginx_label, nginx_kind)}
          {status_card("后端服务", f"端口{APP_PORT}", app_label, app_kind)}
          {status_card("Web入口", f"端口{WEB_PORT}", web_label, web_kind)}
          {status_card("Git仓库", f"{git['current_branch']}@{git['current_commit']}", git_label, git_kind)}
        </div>
        <div class="layout">
          <div class="panel">
            <h2>服务操作</h2>
            {f'<div class="notice">⏳ 部署任务进行中：{html.escape(DEPLOY_JOB["title"])}（开始于 {html.escape(DEPLOY_JOB["started_at"])}）<br>点「部署日志」看实时进度。</div>' if deploy_running else ''}
            <form action="/tools/install-ffmpeg{qs(token)}" method="post" style="display:inline">
              <button class="action dark" type="submit">📦 安装 ffmpeg</button>
            </form>
            <form action="/git/force-sync-all{qs(token)}" method="post" style="display:inline" onsubmit="return confirm('将强制覆盖本地代码并重建重启，确定？')">
              <button class="action danger" type="submit" {deploy_disabled}>🔥 强制全量更新&重启（推荐）</button>
            </form>
            <form action="/git/force-sync{qs(token)}" method="post" style="display:inline" onsubmit="return confirm('将强制覆盖后端本地代码并重建重启，确定？')">
              <button class="action danger" type="submit" {deploy_disabled}>强制更新后端</button>
            </form>
           <form action="/git/faster-sync{qs(token)}" method="post" style="display:inline" onsubmit="return confirm('将轻量更新部署后端，确定？')">
              <button class="action danger" type="submit" {deploy_disabled}>轻量更部后端</button>
            </form>
            <form action="/git/force-sync-web{qs(token)}" method="post" style="display:inline" onsubmit="return confirm('将强制覆盖Web本地代码并重建发布，确定？')">
              <button class="action danger" type="submit" {deploy_disabled}>强制更新Web</button>
            </form>
            <form action="/git/faster-sync-web{qs(token)}" method="post" style="display:inline" onsubmit="return confirm('将轻量更新部署Web，确定？')">
              <button class="action danger" type="submit" {deploy_disabled}>轻量更部Web</button>
            </form>
            <br>
            <form action="/deploy/sync-web{qs(token)}" method="post" style="display:inline">
              <button class="action dark" type="submit" {deploy_disabled}>构建Web端</button>
            </form>
            <form action="/nginx/restart{qs(token)}" method="post" style="display:inline">
              <button class="action" type="submit">重启Nginx</button>
            </form>
            <form action="/app/restart{qs(token)}" method="post" style="display:inline">
              <button class="action dark" type="submit" {deploy_disabled}>重启后端</button>
            </form>
            <a class="action dark" href="/deploy/logs{qs(token)}">🚀 部署日志</a>
            <a class="action dark" href="/app/logs{qs(token)}">📜 查看日志</a>
            <a class="action dark" href="/app/tower-pm2-logs{qs(token)}">📋 tower-pm2日志</a>
            <br>
            <form action="/git/switch-branch{qs(token)}" method="get" style="margin-top:10px">
              <label>切换Web分支：</label>
              <select name="branch">{''.join(f'<option value="{b}"{"selected" if b == web_current_branch else ""}>{b}</option>' for b in web_branches)}</select>
              {f'<input type="hidden" name="token" value="{html.escape(token, quote=True)}">' if PANEL_TOKEN else ''}
              <button class="action dark" type="submit">切换并构建</button>
            </form>
            <form action="/git/switch-app-branch{qs(token)}" method="get" style="margin-top:10px">
              <label>切换后端分支：</label>
              <select name="branch">{''.join(f'<option value="{b}"{"selected" if b == git["current_branch"] else ""}>{b}</option>' for b in app_branches)}</select>
              {f'<input type="hidden" name="token" value="{html.escape(token, quote=True)}">' if PANEL_TOKEN else ''}
              <button class="action dark" type="submit">切换并发布</button>
            </form>
          </div>
          <div class="panel">
            <h2>部署状态</h2>
            <pre>{html.escape(_deploy_status_text())}</pre>
            <h2>操作日志_tower_v_2026.09.09.1</h2>
            <pre>{html.escape(LAST_ACTION_LOG)}</pre>
          </div>
        </div>
      </div>
    </body>
    </html>
    """


@app.post("/app/restart")
def app_restart(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("重启后端（全新构建）", [
        ("清理旧产物 + 安装依赖 + 构建", _step_build_app),
        ("tower-pm2 重启", _step_restart_app),
    ])
    if not started:
        set_last_action_log("重启后端", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/nginx/restart")
def nginx_restart(request: Request):
    if not auth_ok(request):
        return auth_page()
    nginx_reload = _nginx_reload_cmd()
    output = run(f"nginx -t && {nginx_reload}")
    set_last_action_log("重启Nginx", output)
    return redirect_home(request)


@app.post("/deploy/sync-web")
def deploy_sync_web(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("Web构建+发布", [
        ("Web 全量构建", lambda t: run_result(build_web_project_command(), timeout=t)),
        ("同步产物 + 重载 Nginx", lambda t: run_result(_sync_web_publish_cmd(), timeout=t)),
    ])
    if not started:
        set_last_action_log("Web构建+发布", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.get("/git/switch-branch")
def git_switch_branch(request: Request, branch: str = "", token: str = ""):
    if not auth_ok(request):
        return auth_page()
    if not branch: return redirect_home(request)
    safe_branch = shlex.quote(branch)
    safe_dir = shlex.quote(WEB_PROJECT_DIR)
    started = start_deploy_job(f"Web切换分支：{branch}", [
        ("checkout + pull", lambda t: run_result(
            "set -e; "
            f"cd {safe_dir} && "
            f"git checkout {safe_branch} 2>&1 && "
            f"git pull --ff-only origin {safe_branch} 2>&1", timeout=t)),
        ("Web 全量构建", lambda t: run_result(build_web_project_command(), timeout=t)),
        ("同步产物 + 重载 Nginx", lambda t: run_result(_sync_web_publish_cmd(), timeout=t)),
    ])
    if not started:
        set_last_action_log(f"Web切换分支：{branch}", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.get("/git/switch-app-branch")
def git_switch_app_branch(request: Request, branch: str = "", token: str = ""):
    if not auth_ok(request):
        return auth_page()
    if not branch: return redirect_home(request)
    safe_branch = shlex.quote(branch)
    safe_dir = shlex.quote(APP_DIR)
    started = start_deploy_job(f"后端切换分支：{branch}", [
        ("checkout + pull", lambda t: run_result(
            "set -e; "
            f"cd {safe_dir} && "
            f"git checkout {safe_branch} 2>&1 && "
            f"git pull --ff-only origin {safe_branch} 2>&1", timeout=t)),
        ("清理旧产物 + 安装依赖 + 构建", _step_build_app),
        ("tower-pm2 重启", _step_restart_app),
    ])
    if not started:
        set_last_action_log(f"后端切换分支：{branch}", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/git/force-sync")
def git_force_sync(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("后端：强制同步+构建+重启", [
        ("强制同步代码（reset --hard + clean）", _step_force_sync_app),
        ("清理旧产物 + 安装依赖 + 构建", _step_build_app),
        ("tower-pm2 重启", _step_restart_app),
    ])
    if not started:
        set_last_action_log("后端：强制同步+构建+重启", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/git/faster-sync")
def git_faster_sync(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("后端：轻量同步+构建+重启", [
        ("git pull --ff-only", _step_git_pull_app),
        ("安装依赖 + 构建（保留缓存）", _step_build_faster_app),
        ("tower-pm2 重启", _step_faster_restart_app),
    ])
    if not started:
        set_last_action_log("后端：轻量同步+构建+重启", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/git/force-sync-web")
def git_force_sync_web(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("Web：强制同步+构建+发布", [
        ("强制同步 Web 代码", lambda t: run_result(_force_sync_web_cmd(), timeout=t)),
        ("Web 全量构建", lambda t: run_result(build_web_project_command(), timeout=t)),
        ("同步产物 + 重载 Nginx", lambda t: run_result(_sync_web_publish_cmd(), timeout=t)),
    ])
    if not started:
        set_last_action_log("Web：强制同步+构建+发布", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/git/faster-sync-web")
def git_faster_sync_web(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("Web：轻量同步+构建+发布", [
        ("git pull --ff-only（Web）", lambda t: run_result(_faster_sync_web_cmd(), timeout=t)),
        ("Web 轻量构建", lambda t: run_result(build_faster_web_project_command(), timeout=t)),
        ("同步产物 + 重载 Nginx", lambda t: run_result(_sync_web_publish_cmd(), timeout=t)),
    ])
    if not started:
        set_last_action_log("Web：轻量同步+构建+发布", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.post("/git/force-sync-all")
def git_force_sync_all(request: Request):
    if not auth_ok(request):
        return auth_page()
    started = start_deploy_job("🔥 全量更新：同步+构建+重启+发布", [
        ("强制同步后端代码", _step_force_sync_app),
        ("后端全量构建", _step_build_app),
        ("tower-pm2 重启", _step_restart_app),
        ("强制同步 Web 代码", lambda t: run_result(_force_sync_web_cmd(), timeout=t)),
        ("Web 全量构建", lambda t: run_result(build_web_project_command(), timeout=t)),
        ("同步产物 + 重载 Nginx", lambda t: run_result(_sync_web_publish_cmd(), timeout=t)),
    ])
    if not started:
        set_last_action_log("🔥 全量更新", "已有部署任务在运行，本次操作被忽略。")
    return redirect_home(request)


@app.get("/healthz", response_class=PlainTextResponse)
def healthz():
    return "ok"


# ====================== 部署日志：实时查看 ======================

def _deploy_status_payload() -> dict:
    job = dict(DEPLOY_JOB)
    job["log_file"] = DEPLOY_LOG_FILE
    job["log_tail"] = deploy_log_tail(400)
    return job


@app.get("/deploy/status")
def deploy_status(request: Request):
    """部署状态 JSON，供页面轮询。"""
    if not auth_ok(request):
        return PlainTextResponse("unauthorized", status_code=401)
    return _deploy_status_payload()


@app.get("/deploy/logs", response_class=HTMLResponse)
def view_deploy_logs(request: Request, token: str = ""):
    """查看部署实时日志；任务进行中时自动刷新。"""
    if not auth_ok(request):
        return auth_page()

    job = DEPLOY_JOB
    if job["running"]:
        state_html = '<span class="running">⏳ 进行中</span>'
        refresh = "5"
    elif job["ok"] is None:
        state_html = '<span class="muted">暂无部署任务</span>'
        refresh = ""
    elif job["ok"]:
        state_html = '<span class="ok">✅ 成功</span>'
        refresh = ""
    else:
        state_html = '<span class="fail">❌ 失败</span>'
        refresh = ""

    meta = ""
    if job["title"]:
        meta = (f"任务：{html.escape(job['title'])}<br>"
                f"开始：{html.escape(job['started_at'])}"
                + (f"　结束：{html.escape(job['finished_at'])}" if job["finished_at"] else "")
                + (f"<br>结果：{html.escape(job['message'])}" if job["message"] else ""))

    logs = deploy_log_tail(400)
    refresh_tag = f'<meta http-equiv="refresh" content="{refresh}">' if refresh else ""
    back = f"/{qs(token)}"

    return f"""
    <html>
    <head>
      <meta charset="utf-8">
      <title>部署日志 - Toonflow</title>
      {refresh_tag}
      <style>
        body {{font-family:monospace;background:#0a0a0a;color:#dbeafe;margin:0;padding:20px}}
        h1 {{color:#fff;margin-bottom:14px;display:flex;align-items:center;gap:12px}}
        a {{color:#60a5fa;margin-right:20px;text-decoration:none}}
        pre {{background:#111;padding:20px;border-radius:8px;max-height:75vh;overflow:auto;
             font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all}}
        .meta {{background:#111;border:1px solid #1f2937;border-radius:8px;padding:12px 16px;
               margin-bottom:14px;font-size:13px;line-height:1.7;color:#9ca3af}}
        .running {{color:#fbbf24}}
        .ok {{color:#4ade80}}
        .fail {{color:#f87171}}
        .muted {{color:#6b7280}}
      </style>
    </head>
    <body>
      <h1>🚀 部署日志 {state_html}</h1>
      <div>
        <a href="{back}">返回管理页</a>
        <a href="/deploy/logs{qs(token)}">手动刷新</a>
        <a href="/app/logs{qs(token)}">应用日志</a>
        <a href="/app/tower-pm2-logs{qs(token)}">tower-pm2日志</a>
      </div>
      <div class="meta">
        {meta or '（还没有执行过部署任务）'}<br>
        日志文件：{html.escape(DEPLOY_LOG_FILE)}
      </div>
      <pre>{html.escape(logs)}</pre>
    </body>
    </html>
    """


@app.get("/app/logs", response_class=HTMLResponse)
def view_app_logs(request: Request):
    """查看后端应用日志"""
    if not auth_ok(request):
        return auth_page()
    lines = 2000
    logs = get_app_logs(lines)
    logs_escaped = html.escape(logs).replace("\n", "<br>")

    return f"""
    <html>
    <head>
      <meta charset="utf-8">
      <title>后端日志 - Toonflow</title>
      <style>
        body {{font-family:monospace;background:#0a0a0a;color:#4ade80;margin:0;padding:20px}}
        h1 {{color:#fff;margin-bottom:20px;display:flex;align-items:center;gap:10px}}
        a {{color:#60a5fa;margin-right:20px;text-decoration:none}}
        pre {{background:#111;padding:20px;border-radius:8px;max-height:80vh;overflow:auto;font-size:12px;line-height:1.4}}
        .timestamp {{color:#fbbf24}}
        .error {{color:#f87171}}
        .warn {{color:#fbbf24}}
        .btn-clear {{
          background:#dc2626;color:#fff;border:none;padding:8px 16px;border-radius:6px;
          cursor:pointer;font-size:14px;font-weight:600
        }}
        .btn-clear:hover {{background:#b91c1c}}
        .actions {{display:flex;align-items:center;gap:10px;margin-bottom:10px}}
      </style>
    </head>
    <body>
      <h1>后端日志 (最新{lines}行)</h1>
      <div class="actions">
        <a href="/">返回管理页</a>
        <a href="/app/logs?refresh=1">刷新</a>
        <a href="/app/tower-pm2-logs">tower-pm2日志</a>
        <form action="/app/logs/clear" method="post" style="display:inline">
          <button class="btn-clear" type="submit" onclick="return confirm('确定要清空今日后端日志吗？')">🗑 清空日志</button>
        </form>
      </div>
      <pre>{logs_escaped}</pre>
    </body>
    </html>
    """


@app.post("/app/logs/clear")
def clear_app_logs_handler(request: Request):
    """清空后端应用日志"""
    if not auth_ok(request):
        return auth_page()
    output = clear_app_logs()
    set_last_action_log("清空后端日志", output)
    return redirect_logs(request, "/app/logs")


@app.get("/app/tower-pm2-logs", response_class=HTMLResponse)
def view_tower_pm2_logs(request: Request):
    """查看tower-pm2进程日志"""
    if not auth_ok(request):
        return auth_page()
    lines = 500
    logs = get_tower_pm2_logs(lines)
    logs_escaped = html.escape(logs).replace("\n", "<br>")

    return f"""
    <html>
    <head>
      <meta charset="utf-8">
      <title>tower-pm2日志 - Toonflow</title>
      <style>
        body {{font-family:monospace;background:#0a0a0a;color:#4ade80;margin:0;padding:20px}}
        h1 {{color:#fff;margin-bottom:20px;display:flex;align-items:center;gap:10px}}
        a {{color:#60a5fa;margin-right:20px;text-decoration:none}}
        pre {{background:#111;padding:20px;border-radius:8px;max-height:80vh;overflow:auto;font-size:12px;line-height:1.4}}
        .btn-clear {{
          background:#dc2626;color:#fff;border:none;padding:8px 16px;border-radius:6px;
          cursor:pointer;font-size:14px;font-weight:600
        }}
        .btn-clear:hover {{background:#b91c1c}}
        .actions {{display:flex;align-items:center;gap:10px;margin-bottom:10px}}
      </style>
    </head>
    <body>
      <h1>tower-pm2日志 (最新{lines}行)</h1>
      <div class="actions">
        <a href="/">返回管理页</a>
        <a href="/app/logs">应用日志</a>
        <a href="/app/tower-pm2-logs">刷新</a>
        <form action="/app/tower-pm2-logs/clear" method="post" style="display:inline">
          <button class="btn-clear" type="submit" onclick="return confirm('确定要清空tower-pm2日志吗？')">🗑 清空日志</button>
        </form>
      </div>
      <pre>{logs_escaped}</pre>
    </body>
    </html>
    """


@app.post("/app/tower-pm2-logs/clear")
def clear_tower_pm2_logs_handler(request: Request):
    """清空tower-pm2进程日志"""
    if not auth_ok(request):
        return auth_page()
    output = clear_tower_pm2_logs()
    set_last_action_log("清空tower-pm2日志", output)
    return redirect_logs(request, "/app/tower-pm2-logs")


@app.post("/tools/install-ffmpeg")
def tools_install_ffmpeg(request: Request):
    """安装 ffmpeg"""
    if not auth_ok(request):
        return auth_page()
    output = install_ffmpeg()
    set_last_action_log("安装 ffmpeg", output)
    return redirect_home(request)