// How a fake `docker` script starts: its `#!/bin/sh` line and what plays Sandcastle's exec (0.14.1 on), kept together so a
// fake cannot have one without the other. Sandcastle runs each command as `docker exec ... sh -c <wrapper> sh <command>`,
// the wrapper printing `__SANDCASTLE_EXIT_STATUS=<n>` as the last stderr line, and reads an exec without that line as a failure (exit 1 for a CLI that exited 0). This drops the
// wrapper, so the fake's own cases see `... sh -c <command>` as before 0.14.1 and log the call once, runs the fake
// again on that, and prints the line with its status. An exec Sandcastle did not wrap (the kit's own) is left alone.
export const FAKE_DOCKER_HEAD = `#!/bin/sh
if [ "$1" = exec ] && [ -z "$FAKE_DOCKER_UNWRAPPED" ]; then
  case "$*" in
    *__sandcastle_cmd=*)
      drop=0
      for a; do
        shift
        if [ "$drop" = 1 ]; then drop=0; continue; fi
        case "$a" in __sandcastle_cmd=*) drop=1; continue ;; esac
        set -- "$@" "$a"
      done
      FAKE_DOCKER_UNWRAPPED=1 "$0" "$@"; status=$?
      printf '\\n__SANDCASTLE_EXIT_STATUS=%s\\n' "$status" >&2
      exit "$status" ;;
  esac
fi
`;
