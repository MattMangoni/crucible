# Verification Proofs: TLA+, Complete E2E & Candid UI/UX Audit

Crucible treats unit tests as the floor, not proof. Every run—across `quick`, `standard`, and `heavy` tiers—produces concrete, verifiable evidence before opening a PR.

## 1. Formal verification with TLA+ (mandatory on all tiers)

1. Write a TLA+ specification (`.tla` + `.cfg`) modeling the change's state transitions, concurrency, boundaries, and safety/liveness invariants.
2. **Where models live:** write models under `<run-dir>/formal/` by default so target repositories stay clean. Commit `.tla` files into the target repository **only** when the project already tracks TLA+ specs or `spec.md` explicitly asks for it.
3. Run the model checker (TLC / `tla2tools.jar` / Apalache, or the repo's configured TLA+ command) under `crucible lock` and confirm **zero** invariant, property, or deadlock violations.
   - Run TLC with the `tlc` command when it is on the PATH (already capped at 2 workers); look for another toolchain only if it is missing.
   - If no TLA+ toolchain is installed on the machine, pause (`crucible pause`) and report the missing toolchain to the user instead of simulating or skipping the check.
   - Re-check the model whenever subsequent tidy or council edits alter state transitions or invariants.
4. Record the passing check:
   ```sh
   crucible record-proof <run-dir> --kind tla --artifact <run-dir>/formal/<model>.tla --summary "<states explored, invariants verified, 0 violations>"
   ```

## 2. Complete End-to-End tests (mandatory on all tiers)

1. Write and run real end-to-end tests exercising every acceptance criterion in `spec.md` across happy paths, edge cases, invalid inputs, and error/recovery flows.
2. Run against a real local or dedicated test environment (local server, real test database, real browser/HTTP calls)—never against production data.
3. Put the whole suite behind one command that exits non-zero on any failure, then let Crucible run it under the heavy-command lock. The proof is recorded only when the command passes; a failure also clears the previous proof:
   ```sh
   crucible record-proof <run-dir> --kind e2e --summary "<flows and scenarios proven end-to-end>" -- <e2e-command>
   ```
   Do not wrap `<e2e-command>` in `crucible lock` or `crucible verify`: `record-proof` already holds the lock.
4. Run it again after tidy or council fixes and after merging the base, so the proof stays on `HEAD`.

## 3. Candid full-page UI/UX & subtle-animation audit (required when UI is touched)

Applies whenever `contract.proofs.uiAudit` is `"always"` (signed with `--ui`), or `"auto"` when the diff touches any UI (pages, components, styles, templates, layout). Static diff review is blind to visual quality and feel.

1. **Start the app** the way the repository documents it and open **every affected page** (not only an isolated component) with the browser preview tools at **desktop (`1280×800`)**, **phone (`390×844`)**, and **narrow (`320×640`)**.
2. **Exercise every state named in the spec:** loading, empty, error, populated, and interactive flows (clicks, forms, modals, keyboard focus).
3. **Evaluate UI & UX bluntly and decisively (zero sugarcoating):**
   - Check visual hierarchy, spacing, alignment, overflow/horizontal scroll, overlap (nothing covering embeds, players, or dialogs), clipped text, contrast, tap targets, focus rings, and copy clarity.
   - When the ticket includes mockups or screenshots, compare your rendered desktop and mobile screenshots directly against them and call out any mismatch.
   - Produce three concrete lists:
     - **Polish** — rough visual or interaction edges worth tightening right now.
     - **Quick wins** — small, high-leverage UX/UI improvements inside scope.
     - **Improvable items** — broader UX weaknesses to fix now if in scope, or surface clearly in the recap if out of scope.
4. **Evaluate subtle, purposeful animations for a more premium feel:**
   - Assess whether restrained motion (state transitions, enter/exit continuity, subtle press/hover feedback, layout transitions) makes the interaction feel noticeably sharper and more refined—using composite-only properties, respecting `prefers-reduced-motion`, and avoiding decorative clutter. Load animation skills if available in the environment.
   - Implement clear, high-value subtle animations (or state explicitly why a surface is better static).
5. **Apply fixes, commit, and re-verify** (`crucible verify`).
6. **Clean up & attach evidence:**
   - Stop any local dev or mock servers you started and close every preview tab you opened before moving to PR open.
   - Include a concise audit summary (pages & viewports checked, mockup comparison, polish/quick wins applied, animation verdict) in the council round prompt and the final recap.
   - Record the audit:
     ```sh
     crucible record-proof <run-dir> --kind ui-audit --summary "<pages checked, key polish/quick wins and motion decisions>"
     ```
