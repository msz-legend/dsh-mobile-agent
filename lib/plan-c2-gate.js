// SPDX-License-Identifier: Apache-2.0
// Plans cannot enforce the screenshot/observe C2 authorization gate yet.
export function rejectPlanC2(steps) {
  const blocked = steps.find(({ cap }) => cap === 'screenshot' || cap === 'observe')
  return blocked
    ? { code: 'c2-cap-blocked', message: `plan step requires unavailable C2 gate: ${blocked.cap}` }
    : null
}
