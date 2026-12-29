# Safety Interlock Specification — BMW X5 (G05) Air Suspension (`yourname_airsusp`)

## 1. Phase Boundary (Strict Safety Split)

| Phase | Permitted UDS Services | Actuation / Control |
|---|---|---|
| **Phase 1 (Current)** | `0x22` ReadDataByIdentifier, `0x19 02` ReadDTCByStatusMask | **PROHIBITED.** No `0x2E`, `0x2F`, `0x31`, `0x10`, `0x27`, or coding commands exist in the codebase. `reader.js` enforces a hard allowlist (`assertReadOnly`) before any frame reaches `kit/diag.js`. |
| **Phase 2 (Future)** | Above + verified G05 EHC/VDP height control routines/IOControl | **Gated** behind the formal state machine, stationary speed interlock, bounds checks, and fail-safe OEM handback defined below. |

---

## 2. Phase 2 Control State Machine

```text
                +------------------+
   [BOOT] ----> |     DISARMED     | <------------------------------------------+
                +------------------+                                            |
                         |                                                      |
         User taps "Arm" & all interlocks PASS                                  |
                         v                                                      |
                +------------------+   Timeout (5 s) / Cancel / Any fault       |
                |  ARMING_CONFIRM  | ------------------------------------------>+
                +------------------+                                            |
                         |                                                      |
           Explicit second confirmation press                                   |
                         v                                                      |
                +------------------+   User Disarm / Speed > 0 / Stale / Err    |
                |      ARMED       | ------------------------------------------>+
                +------------------+                                            |
                         |                                                      |
       User selects valid preset within mm bounds                               |
                         v                                                      |
                +------------------+   Complete -> return to ARMED              |
                |    ACTUATING     | ----------------------------------> (ARMED)|
                +------------------+                                            |
                         |                                                      |
       ANY movement, timeout, NRC, transport error, or bounds violation         |
                         v                                                      |
                +------------------+   Send OEM ReturnControl + log fault       |
                |  FAULT_RECOVERY  | ------------------------------------------>+
                +------------------+
```

### Mandatory State Invariants
1. **Always Boot `DISARMED`:** The app MUST initialize in `DISARMED` on every cold start, head-unit wake, crash restart, or settings reload. Armed state is **never** persisted to disk (`settings.json` or snapshot files).
2. **Explicit Two-Step Confirmation to Arm:** Entering `ARMED` requires:
   - All pre-arm interlocks passing continuously.
   - Explicit user press of **Arm**, transitioning to `ARMING_CONFIRM` with a 5-second countdown.
   - Explicit second user confirmation press before the countdown expires.
3. **Zero-Speed Hard Gate (`Speed == 0 km/h` + Fresh Timestamp):**
   - Every transition into `ARMING_CONFIRM`, `ARMED`, or `ACTUATING` — and every heartbeat tick while `ARMED` or `ACTUATING` — MUST verify:
     - `speedKmh !== null && speedKmh < 0.5` (`Vehicle2.statusCarSpeed2`)
     - `Date.now() - lastSpeedAt <= 1500 ms` (fresh signal timestamp; stale signals are treated as unsafe/moving).
   - If the car rolls (`speedKmh >= 0.5 km/h`) or the speed signal goes stale, the controller MUST immediately enter `FAULT_RECOVERY` -> `DISARMED`.
4. **Ignition & Vehicle Condition Gate:**
   - `VehicleCondition.statusConditionVehicle` must be `>= 7` (ignition on / drive-ready) and not parked-and-locked.
5. **Strict Mechanical / mm Bounds (Factory & Extended Envelopes):**
   - All requested target offsets MUST be clamped and validated against verified G05 air-spring travel limits before any command is constructed:
     - **Factory Envelope (default):** `-40 mm` (`L1 Load`) to `+40 mm` (`L5 Offroad 2`).
     - **Extended Envelope (opt-in, parked-only):** `-60 mm` (`L0 Ultra Low`) to `+60 mm` (`L6 Max Lift`).
       - Extended levels (`< -40 mm` or `> +40 mm`) MUST require an explicit extended-range opt-in setting (off by default), MUST only execute while stationary (`Speed == 0 km/h`) and in Park (`P`), and MUST immediately hand control back to OEM EHC (`L3 Normal`) on any wheel movement (`>= 0.5 km/h`) or selector change out of Park to avoid bump-stop / rebound-stop damage while driving.
     - **Max single-step delta:** `<= 40 mm` per command (extended transitions step through `-40 mm` / `+40 mm` with plausibility verification).
     - **Max cross-axle / left-right skew:** `<= 15 mm` (abort if sensor plausibility indicates a stuck valve or corner skew > 15 mm).
6. **ECU Identity Verification Gate:**
   - Phase 2 actuation MUST refuse to arm unless both `VDP` (`0x76`) and `EHC` have answered `22 F1 50` (SGBD ID) with a verified G05 SGBD identifier and `mockUds` is `false`.
7. **Automatic Disarm & Return Control to OEM EHC:**
   - On **any** of the following triggers:
     - Vehicle movement (`speedKmh >= 0.5 km/h`) or stale speed timestamp
     - Any UDS Negative Response Code (`0x7F`, excluding `0x78` Response Pending)
     - Any TASU transport error, busy refusal, or response timeout (`> 2500 ms`)
     - App screen hidden, closed, or HMI popup/call taking focus
     - Maximum actuation window exceeded (`> 25 s`)
     - User presses **Disarm**, **BACK**, or **HOME**
   - The controller MUST immediately:
     1. Stop sending any override / keep-alive frames.
     2. Issue OEM `ReturnControlToECU` (e.g., `0x2F <DID> 00`) once confirmed for G05 EHC so factory leveling immediately resumes.
     3. Transition to `DISARMED` and log the trigger reason to `data/airsusp-snapshot.json`.

### User-Configurable Overrides (Phase 2 Opt-In, Safe Defaults)
- **`Parked only (speed gate)` (default: `ON`):**
  - Ships enabled (`true`) so height commands are hard-gated on `Speed == 0 km/h`.
  - If the user explicitly disables `Parked only` in Settings (`false`), the UI MUST show an unmistakable amber `BYPASSED` warning on the interlock panel. Driving outside factory height envelopes carries mechanical and handling risks (bump-stop/rebound-stop contact, altered headlight aim, DSC/ADAS plausibility warnings); the app still enforces thermal cut-out, skew limits, and immediate OEM handback on any transport error or NRC.
- **`Lock suspension height` (default: `OFF`):**
  - Ships disabled (`false`) so OEM EHC auto-leveling remains in control.
  - When enabled (`true`) in Phase 2, the controller holds the currently selected height (factory or extended) against EHC speed-based auto-leveling using verified hold/keep-alive semantics, with mandatory automatic release to OEM EHC if compressor temperature exceeds `95 °C`, corner skew exceeds `15 mm`, or any UDS NRC / transport error occurs.

---

## 3. Pre-Phase 2 Live Verification Checklist

Before any Phase 2 code is written, run Phase 1 on the target 2019 BMW X5 (G05) and capture `data/airsusp-snapshot.json`:
- [ ] Confirm `VDP` (`0x76`) `22 F1 50` SGBD ID and `22 F1 89` software version.
- [ ] Confirm `EHC` diagnostic address (verify whether `0x2D` responds or whether EHC is integrated into `VDP` `0x76` on this build).
- [ ] Confirm exact read-only `0x22` DIDs, byte lengths, endianness, and mm scaling for all 4 corner ride-height sensors and active factory level (`L1`–`L5`).
- [ ] Confirm `0x19 02 0C` DTC reads return clean replies without inducing bus errors or keeping the vehicle awake past `PARKED_GRACE_MS`.
