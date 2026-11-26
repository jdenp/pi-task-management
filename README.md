# pi-task-management

Stops pi from blocking on long commands. Any `bash` call still running after 30s
moves to the background and pi gets its turn back. When it finishes, the result
lands in the conversation as a new turn. Also adds lightweight goals that wait
on those tasks instead of nagging the model while they run.

One extension, four tools, one command. I wrote it because the bigger task and
goal packages are heavy, and a small local model doesn't reliably remember to
background things itself.

## Install

Add the repo folder to `packages` in `~/.pi/agent/settings.json`, or run:

```
pi install C:\Repos\pi-task-management
```

It replaces pi's built-in `bash`. Remove `pi-goal` (both register `/goal`).
`pi-background-tasks` can stay but is superfluous.

## Use

```
bash { command }                     runs in the foreground, backgrounds itself after 30s
bash { command, background: true }   starts in the background straight away
bash { command, timeout: 120 }       kills the command after 120s
task_output                          lists background tasks
task_output { id: 3, lines: 80 }     status and the last 80 lines of task 3
task_kill { id: 3 }                  stops task 3 and everything it started
goal_done { summary }                the model marks the current goal done (only offered while a goal is open)
```

```
/goal <objective>    set a goal and start working on it
/goal                show the current goal
/goal pause          stop nudging
/goal resume         start nudging again
/goal clear          drop the goal
```

## Background tasks

A backgrounded task gets a message into the conversation when it finishes, with
the exit code and the last 30 lines. If the model is busy it lands between tool
calls instead of waiting for the run to end. Tasks finishing within 3s of each
other share one message, and a task whose final output the model already read
with `task_output` gets none. While it runs, pi gets a check-in every 5m
with the last 15 lines and how long it has been quiet, so the model can look and
decide if it's stuck. Check-ins skip while the model is busy.

Logs live in `%TEMP%\pi-task-management\<session id>\task-<id>.log`. Tasks die
with pi: quitting, `/reload` or switching session kills every running task.

## Goals

After each run, pi sends the goal back to the model to keep going, unless:

- a background task is still running (its finish message or check-in wakes pi)
- the run was aborted (Esc means stop)
- messages are already queued

If the model goes 3 nudges in a row without calling a tool, the goal moves to
`waiting` and stops nudging. Replying or `/goal resume` picks it back up.

## Settings

Optional `~/.pi/agent/task-management.json`, read when pi starts:

| key                     | default | purpose                                              |
|-------------------------|---------|------------------------------------------------------|
| `autoBackgroundSeconds` | `30`    | foreground time before a command backgrounds, `0` turns it off |
| `checkInMinutes`        | `5`     | check-in interval for running tasks, `0` turns it off |
| `goalIdleLimit`         | `3`     | nudges without a tool call before a goal waits       |

```json
{ "autoBackgroundSeconds": 60, "checkInMinutes": 15 }
```
