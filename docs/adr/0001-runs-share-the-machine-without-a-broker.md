# Runs share the machine without a broker, and never lose a slot they hold

Runs of different projects share one machine pool by an equal split of its sandbox slots, worked
out by each run from the lock files they already share - not through a central service, and not
by one run taking tickets from many projects. A run above its share stops taking slots but is
never stopped: an agent stopped mid-ticket wastes the allowance it spent and costs the ticket one
of its two attempts, so a share is reached as tickets finish, not at once.

Amended 20261115, the landing slot (#754, #791): beside another live run, one slot of the pool is
kept for any run's landing, and the shares split the pool less that slot; a ticket may take it only
while no run has a landing near. Accepted cost: one idle slot beside another run (two runs on 3
slots work 1 + 1 tickets), so that a landing never waits for a ticket to end.

## Considered Options

- **A central service** that owns the pool and hands out slots. It could also enforce a shared
  usage budget, but it is a process to install, keep alive, recover and keep in step with kit
  updates, while detached runs already outlive the session that started them. Worth revisiting
  only once a cross-project usage budget needs one owner, which first needs a token that can read
  plan usage.
- **One run across projects.** Every part of a run - image, gates, guard, ledger, landing - assumes
  one project; it would be several runs in one process, with more risk and no gain.
- **Taking slots back** (stopping the newest attempts when a share shrinks). Rejected for the cost
  above.

## Consequences

A run that starts while another fills the pool waits for that run's tickets to finish, often
tens of minutes. A run started by an older kit ignores shares until it ends.

Amended 20261115, containers outside the sandbox limit (#790, #1002): a ticket waiting for or in
its gates keeps its container outside `maxSandboxes`, so another ticket's agent pass can use the
slot. Those containers are capped machine-wide at `maxGates`, not per run, and `sandcastle size`
and doctor price `maxSandboxes + maxGates` containers, so the memory bound does not grow with the
number of live runs. At the cap, a ticket keeps its counted slot while it waits.
At most `maxGates` of those containers run a gate at once (a gate takes a gates slot), so
`sandcastle size` and doctor price `maxGates` of them at the gate figure and the rest at the agent
baseline (#1029); the mid-run base check's extra sandbox (`withExtraSlot("sandboxes")`) opens a
container beside them and is not priced.
