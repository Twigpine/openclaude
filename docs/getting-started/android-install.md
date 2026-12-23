# OpenClaude on Android (Termux)

Install [Termux from F-Droid](https://f-droid.org/en/packages/com.termux/) and
run the commands below in Termux. Both options work without Ubuntu or
`proot-distro`. Choose the npm package for everyday use or build from source
if you want to edit OpenClaude.

## Set up Termux

```bash
pkg update && pkg upgrade
pkg install nodejs-lts git ripgrep
node --version
```

OpenClaude requires Node.js 24.22.1 or newer. If your version is older,
update Node.js before continuing.

## Install the published package (recommended)

The npm package includes the built CLI. You can skip Bun and the source build.

```bash
pkg install npm
npm install -g @twigpine/openclaude@latest
openclaude --version
openclaude
```

When you reopen Termux, go to your project directory and run `openclaude`.

## Build from source instead

Termux provides [Bun](https://github.com/termux/termux-packages/tree/master/packages/bun)
for `aarch64` and `x86_64`. If your device has no Bun package, use the npm
install above. Bun builds the CLI and Node.js runs it.

```bash
pkg install bun
cd "$HOME"
git clone https://github.com/Twigpine/openclaude.git
cd openclaude
bun install --frozen-lockfile
bun run build
node dist/cli.mjs --version
node dist/cli.mjs
```

To start the source build from another project or a new Termux session, run
`node "$HOME/openclaude/dist/cli.mjs"` from your project directory.

## Set up a provider

Inside OpenClaude, run `/provider` to choose a [supported provider](../../README.md#supported-providers)
such as OpenRouter and save your profile. See [Quick Start](../../README.md#quick-start)
for more setup options.
