#!/usr/bin/env bash
# Runs a command with the GNU tools WindTunnel's site scripts need first on PATH
# (macOS ships BSD versions of realpath, tar and find). Used by the npm scripts.
if command -v brew >/dev/null 2>&1; then
  prefix=$(brew --prefix)
  for package in coreutils gnu-tar findutils; do
    if [ -d "$prefix/opt/$package/libexec/gnubin" ]; then
      PATH="$prefix/opt/$package/libexec/gnubin:$PATH"
    fi
  done
  export PATH
fi
exec "$@"
