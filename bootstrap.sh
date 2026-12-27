#!/usr/bin/env bash
# Idempotent setup: install pi, merge baseline settings, link configs, register
# this repo as a local pi package. Safe to re-run after editing repo files.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_INSTALLER_URL="https://pi.dev/install.sh"
PI_INSTALLER_API_BASE="${PI_INSTALLER_API_BASE:-https://pi.dev/api/installer/releases}"
PI_AGENT_DIR="$HOME/.pi/agent"

command -v curl >/dev/null || { echo "error: curl not found — install curl first" >&2; exit 1; }
command -v npm >/dev/null || { echo "error: npm not found — install Node.js first" >&2; exit 1; }
node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>22||(maj===22&&min>=19)?0:1)' \
	|| { echo "error: pi requires Node >= 22.19 (current: $(node --version))" >&2; exit 1; }

NPM_PREFIX="$(npm prefix -g)"
if [ ! -w "$NPM_PREFIX/bin" ] || { [ -d "$NPM_PREFIX/lib/node_modules" ] && [ ! -w "$NPM_PREFIX/lib/node_modules" ]; }; then
	cat >&2 <<ERR
error: npm global prefix ($NPM_PREFIX) is not user-writable (system Node install).
Do NOT chmod/sudo it — install Node in userspace instead. Either:
  - nvm (recommended, also gets you Node >= 22.19):
      curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
      exec \$SHELL; nvm install 22
  - or keep system Node (if >= 22.19) with a user prefix:
      npm config set prefix ~/.npm-global
      export PATH=~/.npm-global/bin:\$PATH   # add to your shell rc too
Then re-run this script.
ERR
	exit 1
fi

LATEST_PI_VERSION="$(curl -fsSL "$PI_INSTALLER_API_BASE/latest" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).version))' 2>/dev/null || true)"
INSTALLED_PI_VERSION="$(pi --version 2>/dev/null || true)"
if [ -n "$LATEST_PI_VERSION" ] && [ "$INSTALLED_PI_VERSION" = "$LATEST_PI_VERSION" ]; then
	echo "==> pi already at latest ($LATEST_PI_VERSION)"
else
	echo "==> Installing latest pi via $PI_INSTALLER_URL (current: ${INSTALLED_PI_VERSION:-not installed})"
	install_log="$(mktemp)"
	# The installer prompts on /dev/tty; setsid detaches the controlling
	# terminal so it takes its non-interactive default action instead.
	if command -v setsid >/dev/null 2>&1; then
		run_installer() { setsid sh -c 'curl -fsSL "$1" | sh' _ "$PI_INSTALLER_URL"; }
	else
		run_installer() { sh -c 'curl -fsSL "$1" | sh' _ "$PI_INSTALLER_URL"; }
	fi
	if ! run_installer </dev/null >"$install_log" 2>&1; then
		cat "$install_log" >&2
		rm -f "$install_log"
		echo "error: pi installation failed" >&2
		exit 1
	fi
	rm -f "$install_log"
	# Fresh managed installs may land in a bin dir not yet on PATH.
	if ! command -v pi >/dev/null 2>&1; then
		export PATH="$HOME/.local/bin:$PI_AGENT_DIR/bin:$PATH"
		if command -v pi >/dev/null 2>&1; then
			pi_bin_dir="$(dirname "$(command -v pi)")"
			echo "note: pi was installed into $pi_bin_dir — add it to your PATH" >&2
		fi
	fi
fi
command -v pi >/dev/null || { echo "error: pi is not on PATH after installation" >&2; exit 1; }

echo "==> Preparing memory dir"
mkdir -p "$PI_AGENT_DIR/memory"
[ -f "$PI_AGENT_DIR/memory/MEMORY.md" ] || : > "$PI_AGENT_DIR/memory/MEMORY.md"

echo "==> Merging settings.baseline.json into $PI_AGENT_DIR/settings.json"
node - "$REPO_DIR/settings.baseline.json" "$PI_AGENT_DIR/settings.json" <<'EOF'
const fs = require("fs");
const [baselinePath, settingsPath] = process.argv.slice(2); // argv[1] is "-" (script from stdin)
const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
let settings = {};
try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch {}

// npm package identity = name without the pinned version
const identity = (p) => {
	const s = typeof p === "string" ? p : p.source ?? "";
	return s.replace(/^npm:/, "").replace(/(.+)@.*$/, "$1");
};
const fromBaseline = new Set(baseline.packages.map(identity));
settings.packages = [
	...baseline.packages,
	...(settings.packages ?? []).filter((p) => !fromBaseline.has(identity(p))),
];
for (const [k, v] of Object.entries(baseline)) if (k !== "packages") settings[k] = v;

fs.mkdirSync(require("path").dirname(settingsPath), { recursive: true });
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, "\t") + "\n");
EOF

link() { # link <repo-file> <target>; backs up a pre-existing regular file
	local src="$1" dst="$2"
	if [ -e "$dst" ] && [ ! -L "$dst" ]; then
		echo "    backing up $dst -> $dst.bak"
		mv "$dst" "$dst.bak"
	fi
	ln -sfn "$src" "$dst"
	echo "    $dst -> $src"
}

echo "==> Linking configs"
link "$REPO_DIR/config/web-search.json" "$HOME/.pi/web-search.json"
link "$REPO_DIR/config/mcp.json" "$PI_AGENT_DIR/mcp.json"
echo "==> Seeding models.json from template"
# models.json is the user's own file (real keys live there), never symlinked
# into the repo. -L also clears a dangling symlink from older bootstraps.
if [ -L "$PI_AGENT_DIR/models.json" ] || [ ! -e "$PI_AGENT_DIR/models.json" ]; then
	rm -f "$PI_AGENT_DIR/models.json"
	cp "$REPO_DIR/config/models.json.template" "$PI_AGENT_DIR/models.json"
	echo "    created $PI_AGENT_DIR/models.json from template"
else
	echo "    $PI_AGENT_DIR/models.json exists — left untouched"
fi
link "$REPO_DIR/system-prompts/APPEND_SYSTEM.md" "$PI_AGENT_DIR/APPEND_SYSTEM.md"
# Custom-themes dir (not the package registration) so pi live-reloads edits.
mkdir -p "$PI_AGENT_DIR/themes"
link "$REPO_DIR/themes/pitcock.json" "$PI_AGENT_DIR/themes/pitcock.json"
# powersa rides Node >= 22.19 type stripping, so the .ts file runs directly.
link "$REPO_DIR/bin/powersa.ts" "$(npm prefix -g)/bin/powersa"

echo "==> Registering this repo as a pi package"
pi install "$REPO_DIR"

cat <<'MSG'

Done. Before first run:
  - Work endpoint: edit ~/.pi/agent/models.json (baseUrl + model ids), export POWERPI_WORK_API_KEY
  - Openscale: export OPENSCALE_API_KEY (referenced by $OPENSCALE_API_KEY in models.json)
  - OpenRouter (testing): export OPENROUTER_API_KEY — built-in provider, no models.json entry needed
Then: pi
MSG
