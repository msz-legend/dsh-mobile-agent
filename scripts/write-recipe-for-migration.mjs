// SPDX-License-Identifier: Apache-2.0
// Write a verified Recipe v2 into the HOST app-memory store (no DSH_PROFILE_DIR)
// so the running plugin can migrate it into a Skill via /skills/migrate.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

// Force the HOST path — bypass the harness-injected DSH_PROFILE_DIR.
delete process.env.DSH_PROFILE_DIR
const { createAppMemoryStore } = await import('../lib/app-memory-store.js')

const store = createAppMemoryStore()

const recipe = {
  id: 'sina-inbox-collect-list',
  version: 2,
  package: 'com.sina.mail.free',
  intent: 'Collect all visible Sina Mail inbox rows with bounded scrolling',
  pageSignature: {
    fingerprint: 'fp-989tc4',
    resourceIds: [
      'com.sina.mail.free:id/tvMessageItemDate',
      'com.sina.mail.free:id/tvMessageItemSender',
      'com.sina.mail.free:id/tvMessageItemSubject',
    ],
  },
  elements: [],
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
  status: 'verified',
  source: 'exploration',
}

const saved = await store.save(recipe)
if (!saved) throw new Error('recipe save rejected (sensitive content or invalid v2 shape)')
console.log(JSON.stringify({ file: store.file, id: saved.id, status: saved.status }, null, 2))
