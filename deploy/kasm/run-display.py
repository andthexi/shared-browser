#!/usr/bin/python3
import os
import signal
import socket
import stat
import subprocess
import sys
import time
from pathlib import Path

children = []
stopping = False


def required(name):
    value = os.environ.get(name, '').strip()
    if not value:
        raise RuntimeError(f'missing environment variable: {name}')
    return value


def integer(name, default, minimum, maximum):
    value = os.environ.get(name, str(default))
    try:
        number = int(value)
    except ValueError as error:
        raise RuntimeError(f'invalid environment variable: {name}') from error
    if number < minimum or number > maximum:
        raise RuntimeError(f'invalid environment variable: {name}')
    return number


def terminate(signum, frame):
    global stopping
    stopping = True


def launch(name, args, env):
    child = subprocess.Popen(args, env=env)
    children.append((name, child))
    return child


def check_children():
    for name, child in children:
        code = child.poll()
        if code is not None:
            raise RuntimeError(f'{name} exited unexpectedly with status {code}')


def wait_display(env, server):
    for _ in range(100):
        if stopping:
            raise RuntimeError('startup interrupted')
        if server.poll() is not None:
            raise RuntimeError(f'Kasm display exited before readiness with status {server.returncode}')
        result = subprocess.run(
            ['/usr/bin/xdpyinfo', '-display', env['DISPLAY']],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if result.returncode == 0:
            return
        time.sleep(0.1)
    raise RuntimeError('Kasm display did not become ready')


def notify_ready():
    address = os.environ.get('NOTIFY_SOCKET')
    if not address:
        raise RuntimeError('NOTIFY_SOCKET is not set')
    if address.startswith('@'):
        address = '\0' + address[1:]
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
        channel.connect(address)
        channel.sendall(b'READY=1\nSTATUS=KasmVNC display and window manager are ready')


def check_paths(package):
    required_paths = (
        (package / 'usr/bin/Xkasmvnc', True),
        (package / 'usr/share/kasmvnc/www', False),
        (Path('/usr/bin/xauth'), True),
        (Path('/usr/bin/xdpyinfo'), True),
        (Path('/usr/bin/dbus-run-session'), True),
        (Path('/usr/bin/xfwm4'), True),
    )
    for path, executable in required_paths:
        if executable and (not path.is_file() or not os.access(path, os.X_OK)):
            raise RuntimeError(f'required executable unavailable: {path}')
        if not executable and not path.is_dir():
            raise RuntimeError(f'required directory unavailable: {path}')


def check_web_port(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(('127.0.0.1', port))
        except OSError as error:
            raise RuntimeError(f'Kasm web port 127.0.0.1:{port} is unavailable') from error


def check_display_unused(display):
    number = display[1:].split('.', 1)[0]
    for path in (Path('/tmp/.X11-unix') / f'X{number}', Path('/tmp') / f'.X{number}-lock'):
        if os.path.lexists(path):
            raise RuntimeError(f'display {display} is already in use ({path}); refusing to remove it')


def prepare_auth(auth_path, display):
    auth_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(auth_path.parent, 0o700)
    descriptor = os.open(auth_path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        details = os.fstat(descriptor)
        if not stat.S_ISREG(details.st_mode) or details.st_uid != os.getuid():
            raise RuntimeError('Xauthority is not a regular file owned by this user')
        os.fchmod(descriptor, 0o600)
    finally:
        os.close(descriptor)
    cookie = os.urandom(16).hex()
    subprocess.run(
        ['/usr/bin/xauth', '-f', str(auth_path)],
        input=f'add {display} . {cookie}\n',
        text=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )


def stop_children():
    failed = False
    for name, child in reversed(children):
        if child.poll() is not None:
            continue
        try:
            child.terminate()
            child.wait(timeout=8)
        except subprocess.TimeoutExpired:
            try:
                child.kill()
                child.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                print(f'could not stop {name}; systemd cgroup cleanup is required', file=sys.stderr, flush=True)
                failed = True
        except OSError as error:
            print(f'could not stop {name}: {error}', file=sys.stderr, flush=True)
            failed = True
    return failed


def main():
    global stopping
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    exit_code = 0
    try:
        package_value = Path(required('KASMVNC_PACKAGE_ROOT'))
        runtime_value = Path(required('KASMVNC_RUNTIME_ROOT'))
        if not package_value.is_absolute() or not runtime_value.is_absolute():
            raise RuntimeError('KASMVNC_PACKAGE_ROOT and KASMVNC_RUNTIME_ROOT must be absolute paths')
        package = package_value.resolve(strict=True)
        if runtime_value.is_symlink():
            raise RuntimeError('KASMVNC_RUNTIME_ROOT must not be a symbolic link')
        runtime_value.mkdir(parents=True, exist_ok=True, mode=0o700)
        runtime_info = runtime_value.lstat()
        if not stat.S_ISDIR(runtime_info.st_mode) or runtime_info.st_uid != os.getuid():
            raise RuntimeError('KASMVNC_RUNTIME_ROOT must be a directory owned by this user')
        os.chmod(runtime_value, 0o700)
        runtime = runtime_value.resolve(strict=True)
        display = required('KASMVNC_DISPLAY')
        if not display.startswith(':') or not display[1:].split('.', 1)[0].isdigit():
            raise RuntimeError('KASMVNC_DISPLAY must use the form :<number>')
        web_port = integer('KASMVNC_WEB_PORT', 8444, 1, 65535)
        width = integer('KASMVNC_SCREEN_WIDTH', 1680, 320, 16384)
        height = integer('KASMVNC_SCREEN_HEIGHT', 945, 240, 16384)
        fps = integer('KASMVNC_FRAME_RATE', 30, 1, 30)
        check_paths(package)
        check_web_port(web_port)
        check_display_unused(display)
        runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(runtime, 0o700)
        home = runtime / 'home'
        home.mkdir(mode=0o700, exist_ok=True)
        os.chmod(home, 0o700)
        auth = runtime / 'Xauthority'
        prepare_auth(auth, display)
        env = dict(os.environ)
        env.update(DISPLAY=display, XAUTHORITY=str(auth), DBUS_SESSION_BUS_ADDRESS='unix:path=/dev/null')
        server = launch('KasmVNC', [
            str(package / 'usr/bin/Xkasmvnc'), display,
            '-geometry', f'{width}x{height}', '-depth', '24', '-auth', str(auth),
            '-nolisten', 'tcp', '-noreset', '-localhost', '-interface', '127.0.0.1',
            '-UseIPv6=0', '-websocketPort', str(web_port), '-DisableBasicAuth=1', '-SecurityTypes', 'None',
            '-httpd', str(package / 'usr/share/kasmvnc/www'),
            '-http-header', 'Cross-Origin-Embedder-Policy=require-corp',
            '-http-header', 'Cross-Origin-Opener-Policy=same-origin',
            '-publicIP', '127.0.0.1', '-FrameRate', str(fps),
            '-MaxDisconnectionTime', '0', '-MaxConnectionTime', '0', '-MaxIdleTime', '0',
            '-IdleTimeout', '0', '-DLP_Log', 'off',
        ], env)
        wait_display(env, server)
        if stopping:
            raise RuntimeError('startup interrupted')
        wm_env = dict(env)
        wm_env['HOME'] = str(home)
        launch('xfwm4', [
            '/usr/bin/dbus-run-session', '--', '/usr/bin/xfwm4',
            '--sm-client-disable', '--compositor=off',
        ], wm_env)
        check_children()
        notify_ready()
        while not stopping:
            check_children()
            time.sleep(0.5)
    except Exception as error:
        if not stopping:
            print(str(error), file=sys.stderr, flush=True)
            exit_code = 1
    finally:
        if stop_children():
            exit_code = 1
    return exit_code


if __name__ == '__main__':
    sys.exit(main())
