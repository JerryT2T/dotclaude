#!/usr/bin/env node
/**
 * @hook prompt.cloud.wake
 * @version 0.1.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Cloud container only (manifest `only: "cloud"`): a wake-up prompt that carries a
 *   `wakeId=` counts once per session. The second delivery is told to do nothing
 *   (lib/cloud-wake.js). The person's own words are never touched.
 */

function main(hook) {
  const W = require('../lib/cloud-wake');
  const { prompt_raw: raw, prompt_origin: origin } = require('../lib/project-thread').promptFields(hook);
  const id = W.wakeIdOf(raw, origin);
  if (!id || W.claimWake(hook.session_id, id)) return null;
  return { context: `[cloud-wake] DUPLICATE: this wake-up (wakeId=${id}) already started its run in this session. Do nothing for it: no work, no reply, no other devops hint of this prompt applies. End the turn (in a project thread with mcp__hearthbot__no_reply_needed).` };
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    if (require('../lib/environment').isCloud()) require('../lib/hook-input').runHook(main, { event: 'UserPromptSubmit' });
  } catch { /* fail open */ }
}

module.exports = { main };
