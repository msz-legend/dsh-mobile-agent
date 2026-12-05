// SPDX-License-Identifier: Apache-2.0
// Register the Sina Mail inbox list-collection skill from a captured fingerprint.
import { readFileSync } from 'node:fs'
import { createSkillStore, validateSkill } from '../lib/skill-store.js'

const fingerprintFile = process.argv[2]
if (!fingerprintFile) throw new Error('usage: node register-sina-inbox-skill.mjs <fingerprint.json>')
const fp = JSON.parse(readFileSync(fingerprintFile, 'utf8'))
if (fp.truncated) throw new Error('captured page signature is truncated; reopen inbox and recapture')
if (!/^fp-/.test(fp.fingerprint)) throw new Error('invalid fingerprint')

const skill = {
  id: 'sina-inbox-interview-scan',
  version: 1,
  status: 'verified',
  description: 'Collect Sina Mail inbox rows with bounded scrolling into a structured list.',
  package: 'com.sina.mail.free',
  pageSignature: {
    fingerprint: fp.fingerprint,
    resourceIds: fp.resourceIds,
  },
  preconditions: [{ type: 'screen_state', value: 'on' }],
  variables: [],
  plan: {
    intent: 'Collect all visible Sina Mail inbox rows',
    steps: [
      { cap: 'launch_app', args: { package: 'com.sina.mail.free' } },
      {
        cap: 'collect_list',
        args: {
          fields: {
            date: 'com.sina.mail.free:id/tvMessageItemDate',
            sender: 'com.sina.mail.free:id/tvMessageItemSender',
            subject: 'com.sina.mail.free:id/tvMessageItemSubject',
          },
          guardText: '全部收件夹',
          maxScreens: 30,
          settleMs: 600,
          swipe: { fromX: 628, fromY: 1450, toX: 628, toY: 760, durationMs: 450 },
        },
      },
    ],
    on_failure: 'stop_and_report',
    max_steps: 2,
  },
  verificationNote: 'Verified from direct inbox enumeration with the instrumented collect_list capability; no mail bodies stored.',
}

const checked = validateSkill(skill)
if (!checked.ok) throw new Error(`skill validation failed: ${checked.error}`)
const store = createSkillStore()
const saved = await store.save(checked.skill)
if (!saved.ok) throw new Error(`skill save failed: ${saved.error}`)
console.log(JSON.stringify({ id: saved.skill.id, version: saved.skill.version, contentHash: saved.skill.contentHash, fingerprint: saved.skill.pageSignature.fingerprint, path: store.filePath }, null, 2))
