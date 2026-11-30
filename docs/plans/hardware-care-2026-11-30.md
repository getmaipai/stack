# Hardware care (HW-CARE-01), 2026-11-30

Owner decision (Jesse, in chat 2026-11-30): the Stack may monitor and, when its setting allows, change fans and power
limits on this computer, including the Razer cooling pad. The eGPU smart plug is a later provider (it needs a network
address and a login the Stack does not hold yet).

## What it is

A small provider model in `backend/src/care/`. Each provider reports what it finds on this machine as three lists:
devices, sensors (a number and a unit) and controls (a bounded setting with a safe "automatic" value). A registry
runs the providers every 10 seconds, keeps one hour of history in memory, derives alerts from each sensor's warn and
critical limits, and applies changes. Nothing in the registry or routes names MSI, Razer or NVIDIA.

| Provider | Finds | Controls |
|---|---|---|
| `machine` | chassis (laptop, desktop, server, Mac), model, whether a graphics card sits behind Thunderbolt | none |
| `nvidia` | every card from `nvidia-smi`: temperature, fan, power, load, throttle | power limit in watts, bounded by the card's own minimum and maximum |
| `hwmon` | `/sys/class/hwmon` and thermal zones: package, hottest core, disk, chipset, wireless | none |
| `msi-ec` | `/sys/devices/platform/msi-ec`: CPU and GPU fan and temperature | Cooler Boost, fan mode, shift mode |
| `razer-pad` | USB 1532:0f43 and its fan-curve service | pad fan: automatic curve or a fixed percent |

Cards with no fan control from Linux without a display (the eGPU's own fan) are read only.

## Safety

1. Monitoring is always on and never writes.
2. A change needs the setting `stack.care.management` (off by default), a control that says it is writable, and a value
   inside the control's bounds. The route refuses anything else with a reason.
3. Writes go through one root helper, `scripts/maipai-hwctl.sh`, installed as `/usr/local/sbin/maipai-hwctl` with a
   sudoers rule for the Stack's user. It accepts a fixed list of verbs and validates each value. Without it every control
   reads "not writable: the helper is not installed".
4. A change is a hold with a lease (`stack.care.lease_minutes`, default 15). At the end of the lease, on Stack stop, at
   the next start (after a crash) and the moment a critical alert fires, every hold returns to automatic.

## Routes (`/stack/v1/care`)

`GET /` snapshot (machine, devices, sensors, controls, alerts, management); `GET /history?sensor=&minutes=`;
`PUT /controls/{id}` with `{value}`; `DELETE /controls/{id}` (give back control); `GET /alerts`.

## Screen

Kit page `StackHardwarePage` in `commons/ui/src/stack/`, taking a `StackClient`. It copies `StackMemoryNow` for the live
readings and sparklines and `StackConnectionsPage` for the row-with-action layout. Registered in
`commons/spec/stack/screens.json` as `hardware`. The Overview "This computer" card (admin-ui) reads the same route and
says "Laptop with an eGPU" plus the hottest temperatures.
