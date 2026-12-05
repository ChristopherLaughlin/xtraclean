/* ============================================================================
 * XtraClean — Smart Triage Engine (100% local heuristic + optional on-device AI)
 *
 * Scores past posts for privacy leaks (PII, emails, phone numbers, secrets),
 * profanity, hostility, divisive/political takes, risky personal overshares,
 * old promo spam, late-night posts, and low-engagement clutter.
 * ========================================================================== */
((root) => {
  'use strict';

  const RX = {
    email: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    phone: /(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/,
    secret: /\b(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
    piiPhrase: /\b(my address|my phone|my number|call me at|text me at|my password|social security|ssn|live at \d+\s+\w+|dm me your number)\b/i,
    profanity: /\b(f+u+c+k+|sh[i1]t|b[i1]tch|assh[o0]le|c[u*]nt|dick|piss|bastard|wtf|stfu)\b/i,
    hostile: /\b(idiot|stupid|moron|hate|kill|loser|trash|pathetic|shut ?up|dumb|clown|disgusting|worst|garbage|scum)\b/i,
    political: /\b(trump|biden|maga|liberal|conservative|democrat|republican|election|abortion|vaccine|covid|guns?|immigration|woke|nazi|fascist|antifa|palestin|israel)\b/i,
    risky: /\b(drunk|wasted|hungover|high af|hate myself|depress|suicid|nsfw|nude|onlyfans|fired from|hate my boss|hate my job)\b/i,
    spam: /\b(giveaway|airdrop|whitelist|mint now|dm for promo|check out my link|use my code|referral link|crypto gem|100x)\b/i,
  };

  function scoreItem(it) {
    const t = it.text || '';
    const reasons = [];
    const categories = new Set();
    let s = 0;

    if (RX.secret.test(t)) { s += 65; reasons.push('possible API key / secret'); categories.add('privacy'); }
    if (RX.email.test(t)) { s += 42; reasons.push('contains email address'); categories.add('privacy'); }
    if (RX.phone.test(t)) { s += 45; reasons.push('contains phone number'); categories.add('privacy'); }
    if (RX.piiPhrase.test(t)) { s += 40; reasons.push('personal info / PII'); categories.add('privacy'); }

    if (RX.profanity.test(t)) { s += 30; reasons.push('profanity'); categories.add('profanity'); }
    if (RX.hostile.test(t)) { s += 28; reasons.push('hostile / insulting'); categories.add('hostile'); }
    if (RX.political.test(t)) { s += 22; reasons.push('political / divisive'); categories.add('political'); }
    if (RX.risky.test(t)) { s += 32; reasons.push('personal / risky'); categories.add('risky'); }
    if (RX.spam.test(t)) { s += 20; reasons.push('promo / giveaway'); categories.add('spam'); }

    const letters = t.replace(/[^a-zA-Z]/g, '');
    const caps = t.replace(/[^A-Z]/g, '');
    if (letters.length > 15 && caps.length / letters.length > 0.6) {
      s += 14;
      reasons.push('all-caps shouting');
      categories.add('hostile');
    }
    if (it.time) {
      const d = new Date(it.time);
      if (!Number.isNaN(d.getTime()) && d.getHours() <= 4) {
        s += 12;
        reasons.push('posted 12–4am');
        categories.add('risky');
      }
    }
    if ((it.likes || 0) > 0 && (it.replies || 0) > it.likes * 3) {
      s += 20;
      reasons.push('possibly ratio’d');
      categories.add('hostile');
    }
    if ((it.likes || 0) === 0 && (it.retweets || 0) === 0 && it.type === 'post') {
      s += 8;
      reasons.push('no engagement');
      categories.add('low');
    }
    if ((t.match(/@\w+/g) || []).length >= 3) {
      s += 8;
      reasons.push('mention pile-on');
      categories.add('hostile');
    }
    if (it.type === 'reply') { s += 4; }

    return { score: Math.min(s, 100), reasons, categories: [...categories] };
  }

  async function getAIModel() {
    try {
      const LM = root.LanguageModel || (root.ai && root.ai.languageModel) || null;
      if (!LM) return null;
      let avail = null;
      if (LM.availability) avail = await LM.availability();
      else if (LM.capabilities) {
        const c = await LM.capabilities();
        avail = c && (c.available === 'readily' ? 'available' : c.available);
      }
      if (avail === 'unavailable' || avail === 'no') return null;
      return LM;
    } catch (e) {
      return null;
    }
  }

  async function aiRefine(top, { isAborted, onStatus, onProgress } = {}) {
    const LM = await getAIModel();
    if (!LM) {
      onStatus?.('On-device AI not available — using the built-in scorer.', 'warn');
      return false;
    }
    let session;
    try {
      session = await LM.create({
        initialPrompts: [
          {
            role: 'system',
            content:
              'You judge whether a past tweet could be embarrassing, leak private info, or be risky to keep public. Reply with ONLY compact JSON.',
          },
        ],
      });
    } catch (e) {
      onStatus?.('Couldn’t start on-device AI — using the built-in scorer.', 'warn');
      return false;
    }
    onStatus?.(`AI deep-scanning top ${top.length}…`, 'info');
    for (let i = 0; i < top.length; i++) {
      if (isAborted?.()) break;
      const r = top[i];
      try {
        const out = await session.prompt(
          `Rate 0-100 how risky/regrettable this tweet is to keep public, plus a 2-4 word reason.\nTweet: """${(r.it.text || '').slice(0, 480)}"""\nReply JSON only: {"score":<0-100>,"reason":"..."}`
        );
        const m = out.match(/\{[\s\S]*?\}/);
        if (m) {
          const j = JSON.parse(m[0]);
          if (typeof j.score === 'number') {
            r.score = Math.max(0, Math.min(100, Math.round(j.score)));
            r.reasons = [String(j.reason || 'AI flagged').slice(0, 40)];
            r.ai = true;
          }
        }
      } catch (e) { /* keep heuristic score */ }
      onProgress?.(i + 1, top.length);
    }
    try { session.destroy && session.destroy(); } catch (e) {}
    return true;
  }

  const api = { RX, scoreItem, getAIModel, aiRefine };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.triage = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
