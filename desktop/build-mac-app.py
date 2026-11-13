#!/usr/bin/env python3
"""
Builds, signs, and registers the native macOS Clipflow.app bundle with high-resolution .icns branding.
Self-contained inside desktop/ folder, and reinstalls on the user's Desktop.
"""
import os
import shutil
import subprocess
import plistlib

def main():
    desktop_dir = os.path.dirname(os.path.abspath(__file__))
    project_dir = os.path.dirname(desktop_dir)
    app_path = os.path.join(desktop_dir, 'Clipflow.app')
    icon_path = os.path.join(desktop_dir, 'Clipflow.icns')
    logo_path = os.path.join(project_dir, 'logo.png')
    electron_bin = os.path.join(desktop_dir, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')

    # Ensure Electron runtime is present
    if not os.path.exists(electron_bin):
        print("Restoring Electron runtime in node_modules/electron...")
        install_js = os.path.join(desktop_dir, 'node_modules', 'electron', 'install.js')
        if os.path.exists(install_js):
            subprocess.run(['node', install_js], cwd=desktop_dir, check=True)
        else:
            subprocess.run(['npm', 'install'], cwd=desktop_dir, check=True)

    # Generate Clipflow.icns if needed
    if not os.path.exists(icon_path) and os.path.exists(logo_path):
        print("Generating Clipflow.icns from logo.png...")
        iconset = os.path.join(desktop_dir, 'Clipflow.iconset')
        os.makedirs(iconset, exist_ok=True)
        sizes = [16, 32, 64, 128, 256, 512]
        for s in sizes:
            if s != 64:
                subprocess.run(['sips', '-z', str(s), str(s), logo_path, '--out', f'{iconset}/icon_{s}x{s}.png'], check=True, capture_output=True)
            s2 = s * 2
            if s2 <= 1024:
                subprocess.run(['sips', '-z', str(s2), str(s2), logo_path, '--out', f'{iconset}/icon_{s}x{s}@2x.png'], check=True, capture_output=True)
        subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', icon_path], check=True)
        shutil.rmtree(iconset)

    # Clean previous app bundle in desktop folder
    if os.path.exists(app_path):
        shutil.rmtree(app_path)

    contents_dir = os.path.join(app_path, 'Contents')
    macos_dir = os.path.join(contents_dir, 'MacOS')
    res_dir = os.path.join(contents_dir, 'Resources')

    os.makedirs(macos_dir, exist_ok=True)
    os.makedirs(res_dir, exist_ok=True)

    # Copy icon
    if os.path.exists(icon_path):
        shutil.copy(icon_path, os.path.join(res_dir, 'Clipflow.icns'))
        electron_res = os.path.join(desktop_dir, 'node_modules/electron/dist/Electron.app/Contents/Resources/electron.icns')
        if os.path.exists(os.path.dirname(electron_res)):
            shutil.copy(icon_path, electron_res)

    # Create Info.plist
    plist_data = {
        'CFBundleName': 'Clipflow',
        'CFBundleDisplayName': 'Clipflow',
        'CFBundleIdentifier': 'com.clipflow.desktop',
        'CFBundleVersion': '1.0.0',
        'CFBundleShortVersionString': '1.0.0',
        'CFBundlePackageType': 'APPL',
        'CFBundleSignature': '????',
        'CFBundleExecutable': 'Clipflow',
        'CFBundleIconFile': 'Clipflow',
        'LSMinimumSystemVersion': '10.15',
        'NSHighResolutionCapable': True,
        'NSSupportsAutomaticGraphicsSwitching': True,
    }
    with open(os.path.join(contents_dir, 'Info.plist'), 'wb') as f:
        plistlib.dump(plist_data, f)

    # Create PkgInfo
    with open(os.path.join(contents_dir, 'PkgInfo'), 'w') as f:
        f.write('APPL????')

    # Create executable launcher with self-healing checks
    launcher_path = os.path.join(macos_dir, 'Clipflow')
    launcher_code = f'''#!/bin/bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
if [ -f "$APP_DIR/package.json" ]; then
  DESKTOP_DIR="$APP_DIR"
  PROJECT_DIR="$(cd "$DESKTOP_DIR/.." && pwd)"
elif [ -f "$APP_DIR/desktop/package.json" ]; then
  PROJECT_DIR="$APP_DIR"
  DESKTOP_DIR="$PROJECT_DIR/desktop"
else
  PROJECT_DIR="{project_dir}"
  DESKTOP_DIR="{desktop_dir}"
fi

cd "$DESKTOP_DIR"

export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

ELECTRON_BIN="$DESKTOP_DIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -f "$ELECTRON_BIN" ]; then
  if [ -f "$DESKTOP_DIR/node_modules/electron/install.js" ]; then
    node "$DESKTOP_DIR/node_modules/electron/install.js"
  fi
fi

exec env -u ELECTRON_RUN_AS_NODE "$ELECTRON_BIN" "$DESKTOP_DIR" "$@"
'''

    with open(launcher_path, 'w') as f:
        f.write(launcher_code)
    os.chmod(launcher_path, 0o755)

    # Ad-hoc code signing
    subprocess.run(['codesign', '--force', '--deep', '--sign', '-', app_path], check=True)

    # Touch and update LaunchServices
    subprocess.run(['touch', app_path], check=True)
    lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
    if os.path.exists(lsregister):
        subprocess.run([lsregister, '-f', app_path], check=True)

    print(f"Created and registered {app_path}")

    # Reinstall on Desktop
    desktop_app = os.path.expanduser('~/Desktop/Clipflow.app')
    if os.path.exists(desktop_app):
        if os.path.islink(desktop_app):
            os.unlink(desktop_app)
        else:
            shutil.rmtree(desktop_app)
    shutil.copytree(app_path, desktop_app, symlinks=True)
    subprocess.run(['codesign', '--force', '--deep', '--sign', '-', desktop_app], check=True)
    subprocess.run(['touch', desktop_app], check=True)
    if os.path.exists(lsregister):
        subprocess.run([lsregister, '-f', desktop_app], check=True)

    print(f"Reinstalled on user Desktop at {desktop_app}")

if __name__ == '__main__':
    main()
