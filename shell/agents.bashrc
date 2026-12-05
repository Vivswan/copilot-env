# Sourced from ~/.bashrc or ~/.zshrc, so every construct here must work in both bash and zsh.
# Runtime wiring only: install.sh owns installation, and this file never installs anything.

# shellcheck shell=bash
# Not unset afterwards: the functions below read it at call time. `${(%):-%x}` is zsh's
# $BASH_SOURCE.
# shellcheck disable=SC2296
_COPILOT_AGENTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-${(%):-%x}}")/.." && pwd)"

# BUN_INSTALL is the same override scripts/ensure-bun.sh honors, so the bun that bin/agent
# installed once is the bun this shell finds too.
_COPILOT_BUN_BIN="${BUN_INSTALL:-$HOME/.bun}/bin"
if [ -x "${_COPILOT_BUN_BIN}/bun" ] && ! command -v bun > /dev/null 2>&1; then
    export PATH="${_COPILOT_BUN_BIN}:$PATH"
fi
unset _COPILOT_BUN_BIN

# `agent profile env` is the ONLY output this file ever evals (src/commands/run/env.ts owns what it
# prints; the default profile's directives), so a new subcommand never touches this wrapper.
function agent {
    "${_COPILOT_AGENTS_DIR}/bin/agent" "$@" || return $?
    # stderr stays unsilenced so a failed refresh is visible; the `&&` evals nothing from it,
    # and the command's own success is what the caller sees.
    local _COPILOT_PROFILE_ENV
    _COPILOT_PROFILE_ENV="$("${_COPILOT_AGENTS_DIR}/bin/agent" profile env)" && eval "${_COPILOT_PROFILE_ENV}"
    return 0
}

# stderr is silenced here: bootstrap output on first source would trip Powerlevel10k's
# instant-prompt guard. A failed resolution surfaces on the next `agent` call instead.
_COPILOT_PROFILE_ENV="$("${_COPILOT_AGENTS_DIR}/bin/agent" profile env 2>/dev/null)" && eval "${_COPILOT_PROFILE_ENV}"
unset _COPILOT_PROFILE_ENV
