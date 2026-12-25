(function installMuxThreads(global) {
  'use strict';

  // A phone render of the SAME teemux output the terminal already holds.
  //
  // This is not a second data plane and it invents no metadata: it reads the live buffer rows that the
  // grid-ownership work already gives us (real bytes, real wrap flags) and decides which rows are one
  // message. Everything it keys on is IN THE TEXT - the agent's own glyphs - because the pty stream carries
  // nothing else and the project rule is "no in-band element metadata".
  //
  // The vocabulary was measured from a live agent tab (probe_thread_markers.cjs, tab-5bec, 2026-11-11):
  //   indent 0 + one of these glyphs  -> a message STARTS
  //     ❯ ⏵ ›   the user's prompt line (its body follows at indent 2)
  //     ⏺ ● ○   assistant text, a tool call, or a status note
  //     ⏎ ⎿ └   a tool result block
  //     ✻ ✳ ∗   a run summary ("Cooked for 46m")
  //     ∴ 💭    a thought / reasoning trace
  //   indent 2   the body of the message above (paragraphs, list items, quotes)
  //   indent 5+  tool detail: the sub-lines of a tool result
  //   ─ ━         a separator row: never a message, never body
  //
  // A message keeps absorbing rows until the next indent-0 glyph row. Blank rows belong to whatever is
  // open, so a message's paragraph spacing survives. When the buffer is the ALTERNATE screen a full-screen
  // TUI owns every cell and rows are not conversation scrollback, though structured chrome/pickers can
  // still be inspected for phone controls.

  var LEAD = {
    user:     ['❯', '⏵', '›'],
    assistant:['⏺', '●', '○'],
    tool:     ['⏎', '⎿', '└'],
    // The app cycles its run-summary glyphs, so the list is the ones seen live - but NOT '*' or '-':
    // those are markdown bullets at column 0 in ordinary prose, and they must stay body.
    status:   ['✻', '✳', '✢', '✽', '✺'],
    thought:  ['∴', '💭'],
  };
  var RULE = ['─', '━', '═', '▁', '▔'];
  // The activity line ("✢ Boogieing…", "✽ Noodling…", "⠋ Running tests… (12s)") is a STATUS message, not body.
  // It is not a fixed glyph list - the app cycles stars, Braille spinners, and quadrant glyphs - and the tell
  // is its SHAPE: a spinner glyph + text ending with an ellipsis or an interrupt hint.
  var SPINNER_GLYPH_RE = /^[\s]*[\u2722\u2727\u2733\u2735\u2736\u273a\u273b\u273c\u273d\u2217\u2800-\u28ff\u25dc-\u25df\u25f4-\u25f7\u25d0-\u25d3]\s+\S/;
  var SPINNER = /^\s*(?:[\u2722\u2727\u2733\u2735\u2736\u273a\u273b\u273c\u273d\u2217\u2800-\u28ff\u25dc-\u25df\u25f4-\u25f7\u25d0-\u25d3]\s+.*(?:\u2026|\.\.\.|\((?:esc|ctrl\+c)\s+to\s+interrupt\b)|.*\((?:esc|ctrl\+c)\s+to\s+interrupt\b)/i;
  // A running tool also repaints elapsed-time status rows ("53s · timeout 2m)", "✻ Cooked for 46m"). The
  // ellipsis test above misses those, so every tick was stored as a new status message. They are the same
  // activity with a new clock reading (or a run summary) and collapse to the latest one.
  var TIMER_STATUS = /(?:\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs?|m|min|mins?|h|hr|hrs?)\b|\btimeout\s+\d)/i;
  // Explicit thought-trace headers emitted by agent TUIs.
  var THOUGHT_HEADER = /^\s*(?:(?:\u2234|\ud83d\udcad)\s*\S*|(?:[\u23fa\u25cf\u25cb]\s+)?(?:Thinking(?:\u2026|\.\.\.|:)|Thought\s+for\s+\d|Reasoning:))/i;
  // Tool invocation headers (e.g. "⏺ Bash(ping -n 3 host)", "● Update(main.cpp)").
  var TOOL_NAMES = '(?:Bash|PowerShell|Read|Edit|Update|Write|MultiEdit|Grep|Glob|WebFetch|WebSearch|Agent|Task|Skill|NotebookEdit|TodoWrite|ListDir|ViewFile|RunCommand|Search)';
  var TOOLCALL_RE = new RegExp('^\\s*[\\u23fa\\u25cf\\u25cb]\\s+(?:' + TOOL_NAMES + '\\b|[A-Z][A-Za-z0-9_.-]{1,32}\\()');
  // The tool leaders (and thought marker ∴) are allowed to sit slightly indented; every other leader must be at column 0.
  // Without this, an ordinary bulleted list ("• item", "- item", "> quote") would split a message at every
  // bullet, which is the most common prose shape an agent emits.
  var INDENTED_OK = LEAD.tool.concat(LEAD.thought);
  // The relay's own STATE banner, painted over the top of the screen when the session's output could not be
  // trusted. It is the transport talking, not the agent, and on the conversation surface it read as the first
  // thing the agent had said - so it is chrome, never a message.
  var RELAY_BANNER = /^\s*\[scrollback unavailable\b[^\]]*\]\s*$/i;

  function classify(text, rowMeta) {
    var raw = String(text || '');
    var m = /^([ \t]*)(\S)/.exec(raw);
    if (!m) return { kind: 'blank', indent: 0, lead: '' };
    var indent = m[1].length;
    var ch = m[2];
    if (RELAY_BANNER.test(raw)) return { kind: 'rule', indent: indent, lead: ch };
    if (RULE.indexOf(ch) >= 0) return { kind: 'rule', indent: indent, lead: ch };
    // A SPINNER row starts a status message no matter its glyph, so it can never extend the turn above it.
    if (SPINNER.test(raw)) return { kind: 'status', indent: indent, lead: ch };
    if (THOUGHT_HEADER.test(raw) && indent <= 2) return { kind: 'thought', indent: indent, lead: ch };
    if (indent === 0 && TOOLCALL_RE.test(raw)) return { kind: 'toolcall', indent: indent, lead: ch };
    for (var k in LEAD) {
      if (LEAD[k].indexOf(ch) < 0) continue;
      if (indent !== 0 && INDENTED_OK.indexOf(ch) < 0) break;   // indented bullet = prose, not a message
      return { kind: k, indent: indent, lead: ch };
    }
    if (rowMeta && rowMeta.dim && rowMeta.italic) {
      return { kind: 'thought', indent: indent, lead: '', styled: true };
    }
    return { kind: 'body', indent: indent, lead: ch };
  }

  function rowNum(r, fallback) {
    return (r && typeof r.i === 'number' && isFinite(r.i)) ? r.i : fallback;
  }

  function isPromptLine(text) {
    return /^[ \t]*[\u276f\u23f5\u203a](?:\s.*|\s*)$/.test(String(text || ''));
  }

  // Locate the agent app's live COMPOSER sandwich (rule, prompt line(s), rule) near the bottom of the screen,
  // returning { start, promptStart, promptEnd, ruleEnd } or null. Searching from the bottom within the last
  // ~24 rows keeps markdown `───` blocks in earlier turns from matching, and supports non-empty typed
  // prompts (e.g. `❯ /model`) as well as empty ones (`❯ `).
  function findComposerSandwich(rows) {
    if (!rows || rows.length < 3) return null;
    var minStart = Math.max(0, rows.length - 24);
    for (var i = rows.length - 3; i >= minStart; i--) {
      if (classify(rows[i] && rows[i].text).kind !== 'rule') continue;
      if (!isPromptLine(rows[i + 1] && rows[i + 1].text)) continue;
      // Find the closing rule within 1..6 lines after the prompt start (allows multi-line/wrapped prompt input).
      var closeAt = -1;
      var maxClose = Math.min(rows.length - 1, i + 6);
      for (var j = i + 2; j <= maxClose; j++) {
        var cj = classify(rows[j] && rows[j].text);
        if (cj.kind === 'rule') { closeAt = j; break; }
        if (cj.kind === 'assistant' || cj.kind === 'toolcall' || cj.kind === 'status' || cj.kind === 'tool') break;
      }
      if (closeAt < 0) continue;
      // Sanity guard: a historical prompt box has conversation turns after it; the live composer never does.
      var hasTurnAfter = false;
      for (var k = closeAt + 1; k < rows.length; k++) {
        var ck = classify(rows[k] && rows[k].text);
        if (ck.kind === 'assistant' || ck.kind === 'toolcall') { hasTurnAfter = true; break; }
      }
      if (hasTurnAfter) continue;
      return { start: i, promptStart: i + 1, promptEnd: closeAt - 1, ruleEnd: closeAt };
    }
    return null;
  }

  // Where the agent app's COMPOSER starts, or rows.length when there is none.
  function chromeStart(rows) {
    var sw = findComposerSandwich(rows);
    return sw ? sw.start : (rows ? rows.length : 0);
  }

  // The agent app's own FOOTER widgets, painted over the bottom rows of the screen.
  var FOOTER_TASKS_RE = /^\s*[\u25b8\u25be>]\s*\d+\s+tasks?\b/i;
  var FOOTER = [
    /^\s*Jump to bottom\b/i,
    /^\s*[\u25b8\u25be>]\s*\d+\s+tasks?\s*\(\d+ done/i,
    /^\s*\(ctrl\+[a-z]\)\s*$/i,
    /^\s*Press .* for .*$/i,
    /^\s*Esc to (?:cancel|close|exit)\b/i,
  ];

  function isFooter(text) {
    var t = String(text || '');
    for (var i = 0; i < FOOTER.length; i++) if (FOOTER[i].test(t)) return true;
    return false;
  }

  // The gateway's REAL leaf carousel (LeafWorkspaceDialog.tsx / LeafCarousel, read 2026-11-16):
  //   Box paddingX={2} gap={1}:   ‹  [item W] [item W] ...  ›  All N
  //   W = min(20, max(8, columns - 14))
  //   item = "<number> <name>" + (state ? " · working|approval|failed" : "")
  //          (the FIRST item is the matriarch and has no number)
  //   the CURRENT leaf is drawn INVERSE; nothing in the text marks it.
  // Every item is padded to W and truncated with an ellipsis, so when an item fills its box the gap to the
  // next one is a SINGLE space. Splitting on 2+ spaces therefore merges neighbours - which is exactly how a
  // tap landed on the wrong leaf ("it switches the wrong item").
  // WHAT A BAR ITEM LOOKS LIKE. A row is only a leaf bar if its items are leaf items. Without this, a
  // conversation row that merely MENTIONS a leaf - "(fd94f334…), \"Leaf 3: tv\" (…), \"web; deep5\" (…)" -
  // became a bar whose "leaves" were prose fragments, and tapping one clicked a sentence. Measured live
  // on tab-2470: one message about session ids produced a chip naming the whole line.
  //   prefixed   Leaf 3: tv / [Leaf 2: beta]      (the matriarch and numbered members)
  //   numbered   23 htv-lanes                     (a numbered member)
  //   bare       sndo / harmonizer-suite          (one token; spaces allowed only when geometry vouches
  //                                                for the box)
  // Anything carrying sentence punctuation - quotes, commas, an unbalanced parenthesis - is prose.
  //
  // A box is TRUNCATED with an ellipsis when its item is wider than W, and the cut lands wherever it lands:
  // inside a bare matriarch name ("harmonizer-suite-lo…"), inside the state suffix ("sndo · wo…"), or
  // inside a parenthesis ("22 fix (very-lo…"). Each of those is still one leaf, and refusing it made the
  // whole bar vanish. A member name may carry a balanced parenthesis ("22 fix (v2)"); a sentence fragment
  // still cannot, because it would need quotes, commas, or an unclosed paren that is not the truncation.
  var ITEM_STATE = '(?:\\s+\\u00b7(?:\\s+(?:working|approval|failed|idle|queued)|\\s*[a-z]*\\u2026))?';
  // A leaf NAME is identifier-shaped: words of letters/digits and _ . : / -, joined by single spaces, with
  // at most ONE trailing parenthesised TOKEN ("fix (v2)", "matriarch (v2)", or that token cut by the box's
  // ellipsis, "fix (very-lo…"). A multi-word parenthetical - "(see docs)" - or sentence punctuation - ';',
  // '?', '!' - means the row is prose that happens to sit inside chevrons, so the whole bar is refused.
  // This is what separates "22 fix (v2)" (a leaf) from "2 steps (see docs)" (a sentence).
  var NAME_CHARS = '[A-Za-z0-9_.:\\/-]+';
  var PAREN_TOKEN = '(?:[ ]*(?:\\([A-Za-z0-9_.:\\/-]+\\)|\\([A-Za-z0-9_.:\\/-]*\\u2026))';
  var NAME = NAME_CHARS + '(?:[ ]' + NAME_CHARS + ')*' + PAREN_TOKEN + '?\\u2026?';
  var LEAF_ITEM = new RegExp('^(?:\\[?Leaf\\s+\\d+\\s*:\\s*' + NAME + '\\]?|' +
    '\\d+\\s+' + NAME + '|' + NAME + ')' + ITEM_STATE + '$');
  // The geometry-less tokenizer has no column to say where a bare name ends, so a bare item stays one
  // token; the Leaf-prefixed and numbered forms still carry the names that reach the live bar.
  var LEAF_ITEM_BARE = new RegExp('^(?:\\[?Leaf\\s+\\d+\\s*:\\s*' + NAME + '\\]?|' +
    '\\d+\\s+' + NAME + '|' + NAME_CHARS + PAREN_TOKEN + '?\\u2026?' + ITEM_STATE + ')$');
  // A truncated state suffix names no state; it is cut from the label so the chip shows the leaf's name.
  var CUT_STATE = /\s+\u00b7\s*[a-z]*\u2026$/i;
  function leavesLookLikeLeaves(leaves, re) {
    if (!leaves.length) return false;
    for (var i = 0; i < leaves.length; i++) if (!re.test(leaves[i].label)) return false;
    return true;
  }

  function parseLeafCarousel(raw, rNum, cols, invSpans) {
    // The column count is what makes the box width knowable. Without it this parser would be guessing, so
    // it declines and the tolerant tokenizer below handles the row (which is how the older fixtures are
    // written). The live page always passes term.cols.
    if (!(cols | 0)) return null;
    var open = raw.indexOf('\u2039'), close = raw.lastIndexOf('\u203a');
    if (open < 0 || close < 0 || close <= open) return null;
    // A BAR STARTS AT ITS LEFT ARROW. The gateway pads the row and draws the arrow; a sentence that only
    // contains one ("Step 1 check: ‹ deploy-check ›") is prose, and its chip would tap a word.
    if (!/^\s*$/.test(raw.slice(0, open))) return null;
    // A BAR ENDS AT ITS RIGHT ARROW. Only the count the gateway prints beside it may follow. A sentence
    // that quotes a carousel ("‹ 22 name › means the second leaf") is prose, not a bar.
    if (!/^\s*(?:All\s+\d+)?\s*$/.test(raw.slice(close + 1))) return null;
    if (!/\bLeaf\b|\bAll\s+\d+\b|\b\d+\s+\S/.test(raw)) return null;
    var W = Math.min(20, Math.max(8, ((cols | 0) || 100) - 14));
    var leaves = [];
    var pos = open + 2;                       // the arrow, then one gap column
    while (pos < close) {
      var seg = raw.slice(pos, Math.min(close, pos + W));
      var lead = seg.length - seg.replace(/^\s+/, '').length;
      var text = seg.trim();
      if (text) {
        var state = null;
        var sm = /\s+\u00b7\s+(working|approval|failed|idle|queued)\s*$/i.exec(text);
        if (sm) { state = sm[1].toLowerCase(); text = text.slice(0, sm.index).replace(/\s+$/, ''); }
        else if (CUT_STATE.test(text)) text = text.replace(CUT_STATE, '');
        var num = null, name = text;
        var nm = /^(\d+)\s+(.*)$/.exec(text);
        if (nm) { num = Number(nm[1]); name = nm[2]; }
        leaves.push({ label: text, name: name, number: num, state: state,
                      row: rNum, col: pos + lead, active: false });
      }
      pos += W + 1;
    }
    // Every box must hold a leaf item. One prose fragment is enough to say this row is not a bar: the
    // items are fixed-width, so a real bar cannot have a box full of sentence.
    if (!leavesLookLikeLeaves(leaves, LEAF_ITEM)) return null;
    // active = the item drawn inverse. Without spans, no leaf is active: a guess here renders every chip
    // as "you are here", which is worse than no highlight at all.
    if (Array.isArray(invSpans)) {
      for (var i = 0; i < leaves.length; i++) {
        var a = leaves[i].col, b = a + leaves[i].label.length;
        for (var s = 0; s < invSpans.length; s++) {
          var sp = invSpans[s];
          if (sp && sp[1] > a && sp[0] < b) { leaves[i].active = true; break; }
        }
      }
    }
    return { text: raw.trim(), row: rNum, leaves: leaves,
             arrows: { prev: { row: rNum, col: open }, next: { row: rNum, col: close } } };
  }

  // Parse the gateway leaf bar row, e.g.:
  //   "  ‹ Leaf 3: tv           23 htv-lanes         24 speed-policy      › All 3"
  //   "  < Leaf 1: alpha  |  Leaf 2: beta  |  Leaf 3: gamma >   All 3"
  // Returns { text, row, leaves: [ { label, row, col, active } ] } or null.
  function parseLeafBar(rawText, rNum, cols, invSpans) {
    var raw = String(rawText || '');
    if (!raw.trim()) return null;
    var carousel = parseLeafCarousel(raw, rNum, cols, invSpans);
    if (carousel) return carousel;
    var m = /^(\s*[\u2039<])([\s\S]*?)([\u203a>](?:\s*All\s+\d+)?\s*)$/i.exec(raw);
    var hasLeafKeyword = /\bLeaf\s+\d+\s*:/i.test(raw);
    // A BAR IS DELIMITED. Both arrows, on one row, with nothing after the right one but an optional count.
    // The word "Leaf" appearing in a sentence is not a bar: keying on the keyword alone is how a message
    // ABOUT session ids turned into chips, and a chip is a tap at a cell.
    if (!m) return null;

    var innerStart = m[1].length;
    var inner = m[2];
    var leaves = [];
    // Walk tokens separated by |, │, or 2+ spaces while keeping raw buffer column offsets exact.
    var pos = 0;
    while (pos < inner.length) {
      // Skip separators / leading whitespace
      while (pos < inner.length && (inner[pos] === ' ' || inner[pos] === '\t' || inner[pos] === '|' || inner[pos] === '│')) pos++;
      if (pos >= inner.length) break;
      var end = pos;
      while (end < inner.length) {
        if (inner[end] === '|' || inner[end] === '│') break;
        if (inner[end] === ' ' && inner[end + 1] === ' ') break;
        end++;
      }
      var label = inner.slice(pos, end).replace(/\s+$/, '');
      if (label) {
        leaves.push({
          label: label,
          row: rNum,
          col: innerStart + pos,
          active: false,
          _explicit: /^[\u25cf\u25b8*]/.test(label) || /^\[.*\]$/.test(label),
          _leafPrefix: /^Leaf\s+\d+\s*:/i.test(label),
        });
      }
      pos = end;
    }
    if (!leaves.length) return null;
    // Delimited, but still prose inside the arrows? Then it is not a bar either. The bare form is a single
    // token here because there is no column geometry to say where one item ends; a name with spaces can
    // only be trusted from the fixed-width parse above.
    if (!leavesLookLikeLeaves(leaves, LEAF_ITEM_BARE)) return null;
    // A DELIMITED ROW STILL NEEDS LEAF EVIDENCE. "<div>", "<AlternateScreen>" and "<https://example.com/x>"
    // are one bare token between angle brackets - markup and links an agent prints all the time. A bar
    // either carries the gateway's count ("All N") or names at least one leaf by its prefix or number.
    var counted = /All\s+\d+/i.test(m[3]);
    var named = false, leafPrefixed = false;
    for (var ln = 0; ln < leaves.length; ln++) {
      if (/^\[?Leaf\s+\d+\s*:/i.test(leaves[ln].label)) { leafPrefixed = true; named = true; }
      else if (/^\d+\s+\S/.test(leaves[ln].label)) named = true;
    }
    if (!counted && !named) return null;
    // ‹ › IS THE GATEWAY'S ARROW. < > is ASCII that an agent also prints for markup and status prose -
    // "<200 OK>", "<1 file changed>" - so that form needs stronger leaf evidence than a bare number: the
    // gateway's count, or a real "Leaf N:" name. Otherwise it would take the chrome slot from a real
    // carousel further down the screen.
    var asciiArrow = m[1].indexOf('<') >= 0;
    if (asciiArrow && !counted && !leafPrefixed) return null;
    var explicitCount = 0, leafPrefixCount = 0;
    for (var li = 0; li < leaves.length; li++) {
      if (leaves[li]._explicit) explicitCount++;
      if (leaves[li]._leafPrefix) leafPrefixCount++;
    }
    for (var lj = 0; lj < leaves.length; lj++) {
      var lf = leaves[lj];
      if (explicitCount > 0) lf.active = lf._explicit;
      else if (leafPrefixCount > 0 && (leaves.length === 1 || leafPrefixCount < leaves.length)) lf.active = lf._leafPrefix;
      delete lf._explicit;
      delete lf._leafPrefix;
    }
    return {
      text: raw.trim(),
      row: rNum,
      leaves: leaves,
    };
  }

  function isTransientSpinner(m) {
    if (!m || m.role !== 'status') return false;
    var t = String(m.text || '');
    return SPINNER.test(t) || /\((?:esc|ctrl\+c)\s+to\s+interrupt/i.test(t);
  }
  // A completed run summary has the shape "<status glyph> <past-tense verb> for <duration>" with no
  // live ellipsis/interrupt hint. Any unit (including seconds and compound "1m 12s") and any verb count;
  // a ticking timer text such as "46m 4Xs" or one with an ellipsis stays transient.
  var DURATION_RE = '\\d+(?:\\.\\d+)?\\s*(?:ms|s|secs?|m|mins?|h|hrs?|d)';
  var COMPLETED_TIMER_STATUS = new RegExp(
    '^\\s*[\\u2722\\u2727\\u2733\\u2735\\u2736\\u273a\\u273b\\u273c\\u273d\\u2217\\u2800-\\u28ff\\u25dc-\\u25df\\u25f4-\\u25f7\\u25d0-\\u25d3]\\s+' +
    '(?:[A-Za-z]+ed|Ran|Slept|Built|Wrote|Read|Made|Went|Did|Ate|Met|Hit|Cut|Set|Put)\\s+for\\s+' +
    DURATION_RE + '(?:\\s+' + DURATION_RE + ')*(?:\\s*(?:\\([^)]*\\)|\\u00b7.*))?\\s*$',
    'i'
  );
  function isCompletedTimerStatus(m) {
    if (!m || m.role !== 'status') return false;
    var t = String(m.text || '');
    if (/\u2026|\.\.\.|(?:esc|ctrl\+c)\s+to\s+interrupt/i.test(t)) return false;
    return COMPLETED_TIMER_STATUS.test(t);
  }
  function isTimerStatus(m) {
    if (!m || m.role !== 'status' || isCompletedTimerStatus(m)) return false;
    return TIMER_STATUS.test(String(m.text || ''));
  }
  function isTransientStatus(m) {
    return isTransientSpinner(m) || isTimerStatus(m);
  }

  function messageKey(m) {
    if (m && m.role === 'status' && isTransientStatus(m)) return 'status|\u0000transient';
    var t = String((m && m.text) || '');
    var nl = t.indexOf('\n');
    return ((m && m.role) || 'text') + '|' + (nl < 0 ? t : t.slice(0, nl)).trim();
  }

  function bodyCompatible(aText, bText) {
    var a = String(aText || ''), b = String(bText || '');
    if (a === b) return true;
    if (!a || !b) return false;
    return a.length < b.length ? b.startsWith(a) : a.startsWith(b);
  }

  function messageCompatible(a, b, keyA, keyB) {
    if (!a || !b) return false;
    var ka = keyA !== undefined ? keyA : messageKey(a);
    var kb = keyB !== undefined ? keyB : messageKey(b);
    if (ka !== kb) return false;
    if (ka === 'status|\u0000transient') return true;
    return bodyCompatible(a.text, b.text);
  }

  // Does this frame carry nothing the previous one did not already show? Then return the frame to keep
  // comparing against, and the caller must not merge it; null means it is news. Three shapes are stale:
  //   - the top of the same screen, whole or caught halfway through a clear-and-redraw (the last row may
  //     be cut mid-body);
  //   - the bottom of the same screen, after rows scrolled off the top;
  //   - the same first and last row with rows between them blinked out.
  // Merging one can only misread it: a frame cut just after an old prompt looks like that prompt being
  // asked again, and a layout the aligner cannot settle would append rows on every tick of a still screen.
  function staleFrame(prev, live) {
    var n = (prev && prev.length) || 0, m = (live && live.length) || 0;
    if (!m || m > n) return null;
    function same(p, l) { return p.role === l.role && String(p.text || '') === String(l.text || ''); }
    var i = 0;
    while (i < m && same(prev[i], live[i])) i++;
    if (i === m) return prev;
    if (i === m - 1 && prev[i].role === live[i].role && live[i].text
      && String(prev[i].text || '').indexOf(String(live[i].text) + (live[i].role === 'user' ? '\n' : '')) === 0) return prev;
    var k = 0;
    while (k < m && same(prev[n - 1 - k], live[m - 1 - k])) k++;
    if (k === m) return prev.slice(n - m);
    if (!i || !k) return null;
    var at = 0;
    for (var j = 0; j < m; j++, at++) {
      while (at < n && !same(prev[at], live[j])) at++;
      if (at >= n) return null;
    }
    return prev;
  }

  // THE ORDINARY FRAME. The app draws the bottom of a conversation that only grows at the end, so the top
  // row of the screen is already recorded (it may have lost its first lines off the top) and every recorded
  // turn after it is on the screen, in order. When that holds there is nothing to guess: rows that match
  // are the same rows, a tool's "Running" row that now reads differently is that row finished, and what is
  // left over is new. Returns the merged record, or null when the frame is not of this shape.
  function continueRecord(rec, live, newRow, onUpdate) {
    var n = (rec && rec.length) || 0, m = (live && live.length) || 0;
    if (!n || !m) return null;
    function conv(r) { return r.role === 'user' || r.role === 'assistant'; }
    function norm(r) { return String(r.text || '').replace(/\s+/g, ' ').trim(); }
    function rowsOf(r) { return String(r.text || '').split('\n').map(function (l) { return l.trim(); }); }
    var liveConv = live.filter(conv).length;
    var lo = n, seen = 0;
    while (lo > 0 && n - lo < 2 * m + 50) {
      if (conv(rec[lo - 1]) && ++seen > liveConv + 1) break;
      lo--;
    }
    var ln = live.map(norm), rn = {};
    for (var a = lo; a < n; a++) rn[a] = norm(rec[a]);
    function weight(i, j) {
      if (rec[i].role !== live[j].role || !rn[i] || !ln[j]) return 0;
      // Results often read the same ("(No output)"); the calls above them say whose they are. One still
      // running is matched by its place alone.
      if (live[j].role === 'tool' && UNFINISHED.test(rec[i].text)) return 0;
      if (live[j].role === 'tool' && j > 0 && i > lo && rec[i - 1].role === 'toolcall' && live[j - 1].role === 'toolcall'
        && rn[i - 1] !== ln[j - 1] && !(EXPAND_HINT.test(rn[i - 1]) && EXPAND_HINT.test(ln[j - 1]))) return 0;
      if (rn[i] === ln[j]) return 4;
      if (live[j].role === 'tool' || live[j].role === 'toolcall') return 0;
      // Only the last row can still be growing: once a tool has run under a reply, a longer one that opens
      // the same way is the next reply. A shorter one is this row half drawn only if it ends where a line does.
      if (i === n - 1 && ln[j].indexOf(rn[i]) === 0) return 3;
      return j === m - 1 && String(rec[i].text || '').indexOf(String(live[j].text || '') + '\n') === 0 ? 3 : 0;
    }
    // The top row with its head scrolled off: how many of its lines the record already ends with, and so
    // where its unseen lines begin. -1 when it is not the tail of this row.
    function clipped(i, j) {
      if (live[j].role !== 'text') return -1;
      var w = rowsOf(rec[i]), l = rowsOf(live[j]);
      for (var k = Math.min(w.length, l.length); k > 0; k--) {
        if (k < l.length && i !== n - 1) return -1;
        var x = 0;
        while (x < k && w[w.length - k + x] === l[x]) x++;
        if (x === k && (k === l.length || l.slice(0, k).filter(Boolean).length > 1)) return k;
      }
      return -1;
    }
    // Is live[j] the row rec[i] with new contents? A tool that is still running says so. Otherwise the row
    // above has to vouch for it: under a matched row it is the same slot, but a call at the very top of the
    // screen may be a later run of the same command, and then this is that run's own result.
    function becomes(i, j, underPair, pairAtTop) {
      var r = rec[i], l = live[j];
      if (r.role !== l.role) return false;
      if (r.role === 'tool' && underPair && !pairAtTop) return true;
      // With its call scrolled off, a running row is known by being last or by the row under it matching.
      if (r.role === 'tool') return UNFINISHED.test(r.text) && (underPair || i === n - 1 || (j + 1 < m && weight(i + 1, j + 1) > 0));
      return r.role === 'toolcall' && EXPAND_HINT.test(r.text) && EXPAND_HINT.test(l.text) && (underPair || i === n - 1);
    }
    var best = [];
    for (var i = n; i >= lo; i--) {
      best[i] = [];
      for (var j = m; j >= 0; j--) {
        if (i === n || j === m) { best[i][j] = 0; continue; }
        var w0 = weight(i, j);
        best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], w0 ? w0 + best[i + 1][j + 1] : 0);
      }
    }
    function plan(s, first) {
      var steps = [], i = s + 1, j = first + 1, openNew = false, pairI = s, pairJ = first;
      while (i < n || j < m) {
        var w = i < n && j < m ? weight(i, j) : 0;
        var pair = w && best[i][j] === w + best[i + 1][j + 1];
        var skipRec = !pair && i < n && (j === m || best[i][j] === best[i + 1][j]);
        var skipLive = !pair && j < m && (i === n || best[i][j] === best[i][j + 1]);
        if (!pair && skipRec && skipLive) {
          var under = pairI === i - 1 && pairJ === j - 1;
          pair = becomes(i, j, under, pairJ === first);
          // The call matched but its result did not: this is another run, so the match above was wrong.
          if (!pair && under && pairJ === first && rec[i].role === 'tool' && live[j].role === 'tool') return null;
        }
        if (pair) {
          if (openNew) return null;
          pairI = i; pairJ = j;
          steps.push([i++, j++]);
        } else if (skipRec) {
          if (conv(rec[i])) return null;
          steps.push([i++, -1]);
        } else {
          if (conv(live[j])) openNew = true;
          steps.push([-1, j++]);
        }
      }
      return steps;
    }
    var chosen = null, top = -1, from = 0, cut = -1, score = 0;
    // When output above the composer shrinks, rows nobody has seen yet can come into view over the recorded
    // ones. They go in front of the first row that matches, provided the record from there to its end is on
    // the screen as one unbroken run with a reply in it (a prompt alone can simply have been asked again),
    // and none of them is a recorded turn.
    function unseenAbove(s, first, steps) {
      if (s > n - 2 || !weight(s, first)) return false;
      if (!rec.slice(s).some(function (r) { return r.role === 'assistant'; })) return false;
      for (var t = 0; t < n - 1 - s; t++) if (steps[t][0] < 0 || steps[t][1] < 0) return false;
      for (var u = 0; u < first; u++) {
        for (var v = 0; v < n; v++) if ((v >= lo || conv(rec[v])) && messageCompatible(rec[v], live[u])) return false;
      }
      return true;
    }
    for (var first = 0; first < m && !chosen; first++) {
      for (var s = n - 1; s >= lo; s--) {
        var c = clipped(s, first), got = weight(s, first) || (c > 0 ? 2 : 0) || (becomes(s, first, false, false) ? 1 : 0);
        if (!got || got + best[s + 1][first + 1] <= score) continue;
        var steps = plan(s, first);
        if (!steps) continue;
        if (first > (live[0].role === 'text' ? 1 : 0) && !unseenAbove(s, first, steps)) continue;
        chosen = steps; top = s; from = first; cut = c; score = got + best[s + 1][first + 1];
      }
    }
    if (!chosen) return null;
    // A redraw can push the old frame into scrollback, leaving one exchange in the buffer twice. New turns
    // that repeat a recorded pair word for word are that, not news; the repaint filter sorts them out.
    var recTurns = rec.filter(conv), fresh = [];
    chosen.forEach(function (st) { if (st[0] < 0 && conv(live[st[1]])) fresh.push(live[st[1]]); });
    for (var f = 0; f + 1 < fresh.length; f++) {
      for (var q = 0; q + 1 < recTurns.length; q++) {
        if (messageCompatible(recTurns[q], fresh[f]) && messageCompatible(recTurns[q + 1], fresh[f + 1])) return null;
      }
    }
    function refresh(r, l) {
      var grew = norm(l).length >= norm(r).length;
      if (!grew && l.role !== 'tool' && l.role !== 'toolcall') return;
      if (r.text === l.text && (!l.kind || r.kind === l.kind)) return;
      r.text = l.text; r.kind = l.kind || r.kind;
      if (typeof onUpdate === 'function') onUpdate(r, l);
    }
    var out = rec.slice(0, top);
    for (var above = live[0].role === 'text' ? 1 : 0; above < from; above++) out.push(newRow(live[above]));
    out.push(rec[top]);
    if (cut < 0) refresh(rec[top], live[from]);
    else if (cut < rowsOf(live[from]).length) {
      rec[top].text += '\n' + String(live[from].text).split('\n').slice(cut).join('\n');
      if (typeof onUpdate === 'function') onUpdate(rec[top], live[from]);
    }
    chosen.forEach(function (st) {
      if (st[0] < 0) { out.push(newRow(live[st[1]])); return; }
      if (st[1] >= 0) refresh(rec[st[0]], live[st[1]]);
      out.push(rec[st[0]]);
    });
    return out;
  }

  // Rows that belong to a turn without being one. (The segmenter emits toolcall and tool; "activity" is
  // only an older name for them.)
  function durableRole(r) {
    return r === 'toolcall' || r === 'tool' || r === 'activity' || r === 'thought' || r === 'status';
  }

  // Reconcile the unmatched leading turns of a floating overlap with the recorded prefix in order.
  // Occurrence-aware LCS keeps repeated turns distinct and places newly seen turns between the
  // recorded anchors instead of appending them after the whole prefix.
  function mergeLeadingTurns(recorded, leading, newTurn, onUpdate, overlapRec) {
    var prefixLen = (recorded && recorded.length) || 0;
    var full = recorded;
    var n = prefixLen;
    var m = (leading && leading.length) || 0;
    var out = [];
    if (m && recorded) {
      var keptLeading = [];
      for (var rpl = 0; rpl < m; rpl++) {
        var lrpl = leading[rpl];
        var dropFlagged = false;
        if (lrpl && lrpl.role !== 'user' && lrpl.role !== 'assistant') {
          for (var rpf = 0; rpf < n; rpf++) {
            var rrpf = recorded[rpf];
            if (!rrpf || !rrpf.__reservedPrefix) continue;
            if (rrpf.role === lrpl.role && messageKey(rrpf) === messageKey(lrpl)
              && String(rrpf.text || '') === String(lrpl.text || '')) { dropFlagged = true; break; }
          }
        }
        if (!dropFlagged) keptLeading.push(lrpl);
      }
      if (keptLeading.length !== m) { leading = keptLeading; m = leading.length; }
    }
    if (!m) return recorded.slice();
    var skipFrom = m;
    if (overlapRec && overlapRec.length && m) {
      var maxD = Math.min(m, overlapRec.length);
      for (var dlen = maxD; dlen >= 1; dlen--) {
        var dup = true;
        for (var d = 0; d < dlen; d++) {
          var lmd = leading[m - dlen + d], rmd = overlapRec[d];
          if (!lmd || !rmd || messageKey(lmd) !== messageKey(rmd)
            || !bodyCompatible(lmd.text, rmd.text)
            || (lmd.role !== 'user' && lmd.role !== 'assistant')) { dup = false; break; }
        }
        if (dup) { skipFrom = m - dlen; break; }
      }
    }
    if (!n) {
      for (var a = 0; a < m; a++) if (a < skipFrom) out.push(newTurn(leading[a]));
      return out;
    }
    var recKeys = full.map(messageKey);
    var liveKeys = leading.map(messageKey);
    var recPrevUser = new Int32Array(n);
    var lastRU = -1;
    for (var rui = 0; rui < n; rui++) {
      recPrevUser[rui] = lastRU;
      if (full[rui] && full[rui].role === 'user') lastRU = rui;
    }
    var leadPrevUser = new Int32Array(m);
    var lastLU = -1;
    for (var lui = 0; lui < m; lui++) {
      leadPrevUser[lui] = lastLU;
      if (leading[lui] && leading[lui].role === 'user') lastLU = lui;
    }
    var same = function (i, j) {
      var rr = full[i] && full[i].role, lr = leading[j] && leading[j].role;
      if ((rr !== 'user' && rr !== 'assistant') || (lr !== 'user' && lr !== 'assistant')) return false;
      if (!messageCompatible(full[i], leading[j], recKeys[i], liveKeys[j])) return false;
      if (rr === 'assistant') {
        var rp = recPrevUser[i], lp = leadPrevUser[j];
        if (rp >= 0 && lp >= 0
          && !messageCompatible(full[rp], leading[lp], recKeys[rp], liveKeys[lp])) return false;
      }
      return true;
    };
    var anchors = [];
    function solve(a0, a1, b0, b1) {
      var rows = a1 - a0, cols = b1 - b0;
      if (rows === 0 || cols === 0) return;
      if (rows === 1) {
        for (var j = b0; j < b1; j++) {
          if (same(a0, j)) { anchors.push([a0, j]); return; }
        }
        return;
      }
      var mid = (a0 + a1) >> 1;
      var left = new Uint16Array(cols + 1);
      var cur = new Uint16Array(cols + 1);
      for (var i = a0; i < mid; i++) {
        cur.fill(0);
        for (var c = 0; c < cols; c++) {
          cur[c + 1] = same(i, b0 + c) ? left[c] + 1 : Math.max(left[c + 1], cur[c]);
        }
        var tmp = left; left = cur; cur = tmp;
      }
      var right = new Uint16Array(cols + 1);
      var cur2 = new Uint16Array(cols + 1);
      for (var i2 = a1 - 1; i2 >= mid; i2--) {
        cur2.fill(0);
        for (var c2 = cols - 1; c2 >= 0; c2--) {
          cur2[c2] = same(i2, b0 + c2) ? right[c2 + 1] + 1 : Math.max(right[c2], cur2[c2 + 1]);
        }
        var tmp2 = right; right = cur2; cur2 = tmp2;
      }
      var bestJ = 0, best = -1;
      for (var k = 0; k <= cols; k++) {
        var v = left[k] + right[k];
        if (v > best) { best = v; bestJ = k; }
      }
      solve(a0, mid, b0, b0 + bestJ);
      solve(mid, a1, b0 + bestJ, b1);
    }
    var forcedR = -1, forcedLead = -1, chosenAnchors = null;
    var firstConvIdx = -1;
    for (var lc = 0; lc < skipFrom; lc++) {
      var lcr = leading[lc] && leading[lc].role;
      if (lcr === 'user' || lcr === 'assistant') { firstConvIdx = lc; break; }
    }
    if (firstConvIdx >= 0 && leading[firstConvIdx].role === 'assistant' && skipFrom > 0) {
      var liveFirstText = String(leading[firstConvIdx].text || '');
      var cands = [];
      for (var fi = n - 1; fi >= 0; fi--) {
        var fr = full[fi];
        if (!fr || fr.role !== 'assistant' || !same(fi, firstConvIdx)) continue;
        var recFirstText = String(fr.text || '');
        if (liveFirstText.indexOf(recFirstText) !== 0) continue;
        cands.push({ fi: fi, exact: liveFirstText === recFirstText });
      }
      if (cands.length) {
        var bStart = firstConvIdx + 1;
        var ml = skipFrom - bStart;
        if (ml < 0) ml = 0;
        var scoreByR = new Int32Array(n);
        var nextRow = new Uint16Array(ml + 1);
        var curRow = new Uint16Array(ml + 1);
        for (var r = n - 1; r >= 0; r--) {
          scoreByR[r] = nextRow[0];
          if (ml > 0) {
            curRow[ml] = 0;
            for (var c = ml - 1; c >= 0; c--) {
              curRow[c] = same(r, bStart + c)
                ? nextRow[c + 1] + 1
                : Math.max(nextRow[c], curRow[c + 1]);
            }
            var swapRow = nextRow; nextRow = curRow; curRow = swapRow;
          }
        }
        var bestScore = -1, bestExact = false;
        for (var ci = 0; ci < cands.length; ci++) {
          var cand = cands[ci];
          var score = scoreByR[cand.fi];
          if (score > bestScore || (score === bestScore && cand.exact && !bestExact)) {
            bestScore = score; bestExact = cand.exact;
            forcedR = cand.fi; forcedLead = firstConvIdx;
          }
        }
        if (forcedR >= 0) {
          anchors = [];
          solve(0, n, 0, skipFrom);
          var unforcedAnchors = anchors;
          var recPrompt = recPrevUser[forcedR];
          var unforcedExact = false;
          if (unforcedAnchors.length > bestScore + 1) {
            var forcedText = String(full[forcedR].text || '');
            for (var ua = 0; ua < unforcedAnchors.length; ua++) {
              if (unforcedAnchors[ua][0] !== forcedR) continue;
              var uLead = unforcedAnchors[ua][1];
              var liveText = String(leading[uLead].text || '');
              var bodyOk = liveText === forcedText;
              if (!bodyOk && liveText.indexOf(forcedText) === 0 && recPrompt >= 0) {
                for (var ph = 0; ph < unforcedAnchors.length; ph++) {
                  var ar0 = unforcedAnchors[ph][0];
                  if (ar0 < recPrompt && full[ar0] && full[ar0].role === 'user') { bodyOk = true; break; }
                }
              }
              if (!bodyOk) continue;
              if (recPrompt < 0) { unforcedExact = true; break; }
              for (var up = 0; up < unforcedAnchors.length; up++) {
                if (unforcedAnchors[up][0] === recPrompt) { unforcedExact = true; break; }
              }
              if (unforcedExact) break;
            }
          }
          if (unforcedExact) chosenAnchors = unforcedAnchors;
          else anchors = [];
        }
      }
    }
    if (chosenAnchors) {
      anchors = chosenAnchors;
    } else if (forcedR >= 0) {
      anchors = [];
      anchors.push([forcedR, forcedLead]);
      solve(forcedR + 1, n, forcedLead + 1, skipFrom);
    } else {
      anchors = [];
      solve(0, n, 0, skipFrom);
    }
    var leadMatch = new Array(m);
    for (var z = 0; z < m; z++) leadMatch[z] = -1;
    for (var q = 0; q < anchors.length; q++) leadMatch[anchors[q][1]] = anchors[q][0];
    var anchoredRec = {};
    for (var qr = 0; qr < anchors.length; qr++) anchoredRec[anchors[qr][0]] = true;
    for (var ux = 0; ux < anchors.length; ux++) {
      var uai = anchors[ux][0], ubj = anchors[ux][1];
      if (uai >= prefixLen) break;
      updateRecorded(uai, leading[ubj], ubj);
    }
    var liAfterAnchors = 0;
    for (var ax = 0; ax < anchors.length; ax++) {
      if (anchors[ax][0] >= prefixLen) break;
      liAfterAnchors = anchors[ax][1] + 1;
    }
    var trailingLimit = skipFrom;
    if (trailingLimit > liAfterAnchors) trailingLimit = trimTrailingDup(liAfterAnchors, trailingLimit);
    var actUsedRec = {};
    var actCursor = {};
    var grewDurable = false;
    for (var az = 0; az < m; az++) {
      var al = leading[az];
      if (!al || al.role === 'user' || al.role === 'assistant') continue;
      if (!durableRole(al.role)) continue;
      if (az >= trailingLimit) continue;
      var prevLeadConv = null, nextLeadConv = null;
      for (var pl = az - 1; pl >= 0; pl--) {
        var plr = leading[pl] && leading[pl].role;
        if (plr === 'user' || plr === 'assistant') { prevLeadConv = pl; break; }
      }
      for (var nl = az + 1; nl < trailingLimit; nl++) {
        var nlr = leading[nl] && leading[nl].role;
        if (nlr === 'user' || nlr === 'assistant') { nextLeadConv = nl; break; }
      }
      if (prevLeadConv !== null && leadMatch[prevLeadConv] < 0) continue;
      if (nextLeadConv !== null && leadMatch[nextLeadConv] < 0) continue;
      var hiRec = nextLeadConv !== null ? leadMatch[nextLeadConv] : prefixLen;
      var loRec;
      if (prevLeadConv !== null) {
        loRec = leadMatch[prevLeadConv] + 1;
      } else {
        loRec = 0;
        for (var pb = hiRec - 1; pb >= 0; pb--) {
          var pbr = full[pb] && full[pb].role;
          if (pbr === 'user' || pbr === 'assistant') { loRec = pb + 1; break; }
        }
      }
      var gapKey = (prevLeadConv !== null ? leadMatch[prevLeadConv] : -1)
        + ':' + (nextLeadConv !== null ? leadMatch[nextLeadConv] : prefixLen)
        + ':' + loRec;
      var curAct = actCursor[gapKey] !== undefined ? actCursor[gapKey] : loRec;
      for (var ar = curAct; ar < hiRec; ar++) {
        var arm = full[ar];
        if (!arm || !durableRole(arm.role)) continue;
        if (actUsedRec[ar]) continue;
        if (messageKey(arm) === messageKey(al) && (String(arm.text || '') === String(al.text || '')
          || (arm.__reservedPrefix && bodyCompatible(arm.text, al.text)))) {
          if (String(al.text || '').length > String(arm.text || '').length) {
            arm.text = al.text;
            arm.kind = al.kind || arm.kind;
            if (typeof onUpdate === 'function') onUpdate(arm, al);
          }
          actUsedRec[ar] = true;
          leadMatch[az] = ar;
          actCursor[gapKey] = ar + 1;
          break;
        }
      }
      if (leadMatch[az] < 0) {
        for (var far = 0; far < n; far++) {
          var farm = full[far];
          if (!farm || !durableRole(farm.role) || actUsedRec[far]) continue;
          if (farm.__reservedPrefix && messageKey(farm) === messageKey(al) && bodyCompatible(farm.text, al.text)
            && String(al.text || '').length > String(farm.text || '').length) {
            farm.text = al.text;
            farm.kind = al.kind || farm.kind;
            grewDurable = true;
            if (typeof onUpdate === 'function') onUpdate(farm, al);
            actUsedRec[far] = true;
            leadMatch[az] = far;
            break;
          }
        }
      }
    }
    function updateRecorded(idx, lm, leadIdx) {
      var r = full[idx];
      if (!r || !lm) return;
      var hasPrevConv = false;
      for (var pli = 0; pli < leadIdx; pli++) {
        var plr = leading[pli] && leading[pli].role;
        if (plr === 'user' || plr === 'assistant') { hasPrevConv = true; break; }
      }
      var exactLater = false;
      var overlapPromptMismatch = false;
      var overlapPrompt = null;
      if (overlapRec && overlapRec.length) {
        for (var oi = 0; oi < overlapRec.length; oi++) {
          var oir = overlapRec[oi] && overlapRec[oi].role;
          if (oir === 'user') { overlapPrompt = overlapRec[oi]; break; }
          if (oir === 'assistant') break;
        }
      }
      if (overlapRec && overlapRec.length) {
        var overKey = overlapPrompt ? messageKey(overlapPrompt) : '';
        var overText = overlapPrompt ? String(overlapPrompt.text || '') : '';
        for (var er2 = idx + 1; er2 < full.length && !overlapPromptMismatch; er2++) {
          var em2 = full[er2];
          if (!em2 || em2.role !== lm.role || messageKey(em2) !== messageKey(lm)
            || String(em2.text || '') !== String(lm.text || '')) continue;
          if (anchoredRec[er2]) continue;
          var ou = recPrevUser[er2];
          if (ou > idx && full[ou] && full[ou].role === 'user'
            && (!overlapPrompt || messageKey(full[ou]) !== overKey
              || String(full[ou].text || '') !== overText)) overlapPromptMismatch = true;
        }
      }
      for (var er = idx + 1; er < full.length; er++) {
        var em = full[er];
        if (!em) continue;
        if (em.role === lm.role && messageKey(em) === messageKey(lm)
          && String(em.text || '') === String(lm.text || '')) {
          if (!anchoredRec[er]) { exactLater = true; break; }
          continue;
        }
        if ((hasPrevConv || (anchoredRec[er] && !overlapPromptMismatch))
          && (em.role === 'user' || em.role === 'assistant')) break;
      }
      if (!exactLater && String(lm.text || '').length > String(r.text || '').length) {
        r.text = lm.text; r.kind = lm.kind || r.kind;
        if (typeof onUpdate === 'function') onUpdate(r, lm);
      }
    }
    function trimTrailingDup(from, end) {
      var pos = end;
      while (pos - from >= 2) {
        var best = 0;
        var maxK2 = Math.min(recorded.length, pos - from);
        for (var k2 = maxK2; k2 >= 2 && !best; k2--) {
          var lastConv2 = null;
          for (var q2 = pos - 1; q2 >= pos - k2; q2--) {
            var q2r = leading[q2] && leading[q2].role;
            if (q2r === 'user' || q2r === 'assistant') { lastConv2 = leading[q2]; break; }
          }
          if (!lastConv2 || lastConv2.role !== 'assistant') continue;
          var preConv2 = null, preConv2Idx = -1;
          for (var q3 = pos - k2 - 1; q3 >= 0; q3--) {
            var q3r = leading[q3] && leading[q3].role;
            if (q3r === 'user' || q3r === 'assistant') { preConv2 = leading[q3]; preConv2Idx = q3; break; }
          }
          if (preConv2 && preConv2.role === 'user') {
            var firstConvWin = -1;
            for (var qw = pos - k2; qw < pos; qw++) {
              var qwr = leading[qw] && leading[qw].role;
              if (qwr === 'user' || qwr === 'assistant') { firstConvWin = qw; break; }
            }
            var durableEnd = firstConvWin >= 0 ? firstConvWin : pos;
            var hasDurable2 = false;
            for (var dq = preConv2Idx + 1; dq < durableEnd; dq++) {
              var dqr = leading[dq] && leading[dq].role;
              if (durableRole(dqr)) { hasDurable2 = true; break; }
            }
            if (hasDurable2) {
              var blockMatches2 = false;
              for (var jb = 0; jb + k2 <= recorded.length && !blockMatches2; jb++) {
                var sameB = true;
                for (var xb = 0; xb < k2; xb++) {
                  var rb = recorded[jb + xb], mb = leading[pos - k2 + xb];
                  if (!rb || !mb || messageKey(rb) !== messageKey(mb)
                    || String(rb.text || '') !== String(mb.text || '')) { sameB = false; break; }
                }
                if (sameB) blockMatches2 = true;
              }
              if (blockMatches2) break;
            }
            continue;
          }
          for (var j2 = 0; j2 + k2 <= recorded.length; j2++) {
            var same2 = true;
            for (var x2 = 0; x2 < k2; x2++) {
              var r2 = recorded[j2 + x2], m2 = leading[pos - k2 + x2];
              if (!r2 || !m2 || messageKey(r2) !== messageKey(m2)
                || String(r2.text || '') !== String(m2.text || '')) { same2 = false; break; }
            }
            if (same2) { best = k2; break; }
          }
        }
        if (!best) break;
        pos -= best;
      }
      return pos;
    }
    function emitGap(riStart, riEnd, liStart, liEnd) {
      var hasMatchedAct = false;
      for (var mg = liStart; mg < liEnd; mg++) {
        var mgr = leading[mg] && leading[mg].role;
        if (mg < skipFrom && mgr !== 'user' && mgr !== 'assistant'
          && leadMatch[mg] >= 0 && leadMatch[mg] < riEnd) {
          hasMatchedAct = true;
          break;
        }
      }
      if (!hasMatchedAct) {
        var rr0 = riStart;
        while (rr0 < riEnd) out.push(recorded[rr0++]);
        for (var lr0 = liStart; lr0 < liEnd; lr0++) {
          if (lr0 >= skipFrom || leadMatch[lr0] >= 0) continue;
          var lr0row = leading[lr0];
          if (grewDurable && lr0row && (lr0row.role === 'user' || lr0row.role === 'assistant')) {
            var lr0dup = false;
            for (var lr0r = 0; lr0r < riStart; lr0r++) {
              var lr0rec = recorded[lr0r];
              if (lr0rec && lr0rec.role === lr0row.role && messageKey(lr0rec) === messageKey(lr0row)
                && bodyCompatible(lr0rec.text, lr0row.text)) { lr0dup = true; break; }
            }
            if (lr0dup) continue;
          }
          if (lr0row) out.push(newTurn(lr0row));
        }
        return;
      }
      var rc = riStart, ln = liStart;
      for (var lm2 = liStart; lm2 < liEnd; lm2++) {
        if (lm2 >= skipFrom) continue;
        var lrow2 = leading[lm2];
        if (!lrow2) continue;
        if (lrow2.role === 'user' || lrow2.role === 'assistant') continue;
        if (leadMatch[lm2] >= 0 && leadMatch[lm2] >= riStart && leadMatch[lm2] < riEnd) {
          var ar2 = leadMatch[lm2];
          while (rc < ar2) out.push(recorded[rc++]);
          for (var qn = ln; qn < lm2; qn++) {
            if (qn >= skipFrom || leadMatch[qn] >= 0) continue;
            if (leading[qn]) out.push(newTurn(leading[qn]));
          }
          if (ar2 >= rc && ar2 < riEnd) { out.push(recorded[ar2]); rc = ar2 + 1; }
          ln = lm2 + 1;
        }
      }
      while (rc < riEnd) out.push(recorded[rc++]);
      for (var qn2 = ln; qn2 < liEnd; qn2++) {
        if (qn2 >= skipFrom || leadMatch[qn2] >= 0) continue;
        if (leading[qn2]) out.push(newTurn(leading[qn2]));
      }
    }
    var ri = 0, li = 0;
    for (var x = 0; x < anchors.length; x++) {
      var ai = anchors[x][0], bj = anchors[x][1];
      if (ai >= prefixLen) break;   // overlap anchors are emitted by the caller
      var clipSuffix = false;
      if (x === 0 && li === 0 && bj > 0 && bj <= prefixLen) {
        clipSuffix = true;
        for (var ct = 0; ct < bj; ct++) {
          var cl = leading[ct], cr = recorded[prefixLen - bj + ct];
          if (leadMatch[ct] >= 0 || anchoredRec[prefixLen - bj + ct] || !cl || !cr
            || (cl.role !== 'user' && cl.role !== 'assistant')
            || messageKey(cl) !== messageKey(cr)
            || String(cl.text || '') !== String(cr.text || '')) { clipSuffix = false; break; }
        }
      }
      if (clipSuffix) {
        while (ri < ai) out.push(recorded[ri++]);
        li = bj;
      } else {
        emitGap(ri, ai, li, bj);
        ri = ai; li = bj;
      }
      var r = recorded[ri];
      out.push(r);
      ri++; li++;
    }
    if (trailingLimit > li) {
      emitGap(ri, prefixLen, li, trailingLimit);
    } else {
      while (ri < prefixLen) out.push(recorded[ri++]);
    }
    return out;
  }

  // Reconcile the observed tail against recorded history: remove exact duplicate blocks and
  // clipped recorded-context runs (ordered suffix evidence only), reserve a recorded pending user
  // prompt until its response arrives, and preserve genuinely new turns in order.
  function filterRepaintTail(recorded, live, start, noPending, onUpdate) {
    var rec = Array.isArray(recorded) ? recorded : [];
    var src = Array.isArray(live) ? live : [];
    var from = Math.max(0, start | 0);
    function msgEq(a, b) {
      return !!a && !!b && messageKey(a) === messageKey(b)
        && String(a.text || '') === String(b.text || '');
    }
    function eqAt(at, recAt, len) {
      for (var x = 0; x < len; x++) if (!msgEq(src[at + x], rec[recAt + x])) return false;
      return true;
    }
    var pendingMsg = null;
    var pendingIndex = -1;
    if (!noPending) {
      for (var pci = rec.length - 1; pci >= 0; pci--) {
        var pcr = rec[pci] && rec[pci].role;
        if (pcr === 'user' || pcr === 'assistant') {
          if (pcr === 'user') { pendingMsg = rec[pci]; pendingIndex = pci; }
          break;
        }
      }
    }
    var prevConv = null;
    for (var pi = from - 1; pi >= 0; pi--) {
      var pr = src[pi] && src[pi].role;
      if (pr === 'user' || pr === 'assistant') { prevConv = src[pi]; break; }
    }
    var pendingCovered = !!(pendingMsg && prevConv
      && messageCompatible(prevConv, pendingMsg));
    var reserveCandidates = [];
    if (pendingMsg && !pendingCovered) {
      for (var ri = from; ri < src.length; ri++) {
        if (!msgEq(src[ri], pendingMsg)) continue;
        var novelAssist = false;
        for (var aj = from; aj < ri && !novelAssist; aj++) {
          var am = src[aj];
          if (!am || am.role !== 'assistant') continue;
          var known = false;
          for (var rk = 0; rk < rec.length; rk++) {
            var rm = rec[rk];
            if (rm && rm.role === 'assistant' && messageKey(rm) === messageKey(am)
              && bodyCompatible(rm.text, am.text)) { known = true; break; }
          }
          if (!known) novelAssist = true;
        }
        if (!novelAssist) reserveCandidates.push(ri);
      }
    }
    var reserveAt = -1;
    var limit = src.length;
    var base = pendingMsg ? rec.slice(0, pendingIndex) : rec;
    function blockAt(at, lim) {
      if (lim === undefined) lim = limit;
      if (at >= lim) return 0;
      var remLen0 = lim - at;
      if (remLen0 > 1) {
        var exactFull0 = false;
        for (var ex0 = 0; ex0 + remLen0 <= rec.length; ex0++) {
          if (eqAt(at, ex0, remLen0)) { exactFull0 = true; break; }
        }
        if (!exactFull0) {
          var liveConvSeq0 = [];
          for (var lc0 = at; lc0 < lim; lc0++) {
            var lcr0 = src[lc0] && src[lc0].role;
            if (lcr0 === 'user' || lcr0 === 'assistant') liveConvSeq0.push({ row: src[lc0], idx: lc0 });
          }
          for (var rj0 = 0; rj0 < rec.length; rj0++) {
            var rjr0 = rec[rj0] && rec[rj0].role;
            if (rjr0 !== 'user' && rjr0 !== 'assistant') continue;
            var ri0 = rj0, matched0 = 0, anyDiff0 = false, lastRole0 = null, lastLiveIdx0 = -1;
            for (var lv0 = 0; lv0 < liveConvSeq0.length && ri0 < rec.length; lv0++) {
              while (ri0 < rec.length) {
                var rr0 = rec[ri0] && rec[ri0].role;
                if (rr0 === 'user' || rr0 === 'assistant') break;
                ri0++;
              }
              if (ri0 >= rec.length) break;
              var lr0 = liveConvSeq0[lv0].row, rrRow0 = rec[ri0];
              if (!lr0 || messageKey(lr0) !== messageKey(rrRow0)
                || !bodyCompatible(rrRow0.text, lr0.text)) break;
              if (String(lr0.text || '') !== String(rrRow0.text || '')) anyDiff0 = true;
              matched0++;
              lastRole0 = lr0.role;
              lastLiveIdx0 = liveConvSeq0[lv0].idx;
              ri0++;
              if (matched0 >= 2 && anyDiff0 && lastRole0 === 'assistant') {
                var spanLen0 = lastLiveIdx0 - at + 1;
                var exactComp0 = false;
                for (var ex1 = 0; ex1 + spanLen0 <= rec.length; ex1++) {
                  if (eqAt(at, ex1, spanLen0)) { exactComp0 = true; break; }
                }
                if (!exactComp0) return 0;
              }
            }
          }
        }
      }
      var maxK = Math.min(rec.length, src.length - at, lim - at);
      for (var k = maxK; k >= 2; k--) {
        var endOk = false;
        for (var ei = at + k - 1; ei >= at; ei--) {
          var erole = src[ei] && src[ei].role;
          if (erole === 'user' || erole === 'assistant') { endOk = erole === 'assistant'; break; }
        }
        if (!endOk) continue;
        for (var j = 0; j + k <= rec.length; j++) {
          if (eqAt(at, j, k)) return k;
        }
      }
      return 0;
    }
    function clippedEnd(at, lim, boundaryOk) {
      if (lim === undefined) lim = limit;
      for (var q = at + 1; q <= lim; q++) {
        var len = q - at;
        if (len > base.length) break;
        var same = true;
        for (var x = 0; x < len; x++) {
          if (!msgEq(src[at + x], base[base.length - len + x])) { same = false; break; }
        }
        if (same && ((q < lim && blockAt(q, lim) > 0) || (boundaryOk && q === lim))) return q;
      }
      return -1;
    }
    function applyUpdatesList(updates) {
      for (var u = 0; updates && u < updates.length; u += 2) {
        var ur = updates[u], us = updates[u + 1];
        if (!ur || !us) continue;
        if (String(us.text || '').length <= String(ur.text || '').length) continue;
        ur.text = us.text;
        ur.kind = us.kind || ur.kind;
        if (typeof onUpdate === 'function') onUpdate(ur, us);
      }
    }
    function skipBeforeDuplicateSuffix(at, lim, updateSink, boundaryOk) {
      if (lim === undefined) lim = limit;
      var tgt = base;
      var maxLen = Math.min(lim - at - (boundaryOk ? 1 : 0), tgt.length);
      function noteUpdate(updates, rrow, srow) {
        if (String(srow.text || '').length > String(rrow.text || '').length
          && bodyCompatible(rrow.text, srow.text)) updates.push(rrow, srow);
      }
      for (var len = 1; len <= maxLen; len++) {
        var q = at + len;
        for (var recStart = 0; recStart < tgt.length; recStart++) {
          var preOk = true, preUpdates = [], recPosP = recStart, skippedDurPre = false;
          for (var px = 0; px < len; px++) {
            while (recPosP < tgt.length) {
              var durP = tgt[recPosP];
              if (durP && durP.role !== 'user' && durP.role !== 'assistant') {
                recPosP++; skippedDurPre = true;
              } else break;
            }
            var pr = recPosP < tgt.length ? tgt[recPosP] : null, pm = src[at + px];
            if (!pr || !pm || messageKey(pr) !== messageKey(pm)
              || !bodyCompatible(pr.text, pm.text)
              || (from !== 0 && String(pr.text || '') !== String(pm.text || ''))) { preOk = false; break; }
            if (from === 0) noteUpdate(preUpdates, pr, pm);
            recPosP++;
          }
          if (!preOk) continue;
          var memo = {};
          function walkMatch(walk, recPos, sawBlock, skippedDur) {
            if (recPos >= tgt.length) {
              if (sawBlock || (from === 0 && skippedDur) || (boundaryOk && walk >= lim) || blockAt(walk, lim) > 0) return { updates: [] };
              return null;
            }
            var mk = walk + ':' + recPos + ':' + (sawBlock ? 1 : 0) + ':' + (skippedDur ? 1 : 0);
            if (Object.prototype.hasOwnProperty.call(memo, mk)) return memo[mk];
            var tr2 = tgt[recPos], tm2 = walk < lim ? src[walk] : null;
            var tr2Durable = tr2 && tr2.role !== 'user' && tr2.role !== 'assistant';
            if (tr2Durable) {
              var skipSub = walkMatch(walk, recPos + 1, sawBlock, true);
              if (skipSub) { memo[mk] = skipSub; return skipSub; }
            }
            if (walk >= lim) { memo[mk] = null; return null; }
            if (tr2 && tm2 && messageKey(tr2) === messageKey(tm2)
              && bodyCompatible(tr2.text, tm2.text)
              && (from === 0 || String(tr2.text || '') === String(tm2.text || ''))) {
              var sub = walkMatch(walk + 1, recPos + 1, sawBlock, skippedDur);
              if (sub) {
                var nextU = sub.updates.slice();
                if (from === 0) noteUpdate(nextU, tr2, tm2);
                memo[mk] = { updates: nextU };
                return memo[mk];
              }
            }
            var bk2 = blockAt(walk, lim);
            for (var bl = bk2; bl >= 2; bl--) {
              if (blockAt(walk, walk + bl) !== bl) continue;
              var sub2 = walkMatch(walk + bl, recPos, true, skippedDur);
              if (sub2) { memo[mk] = sub2; return sub2; }
            }
            memo[mk] = null;
            return null;
          }
          var result = walkMatch(q, recPosP, false, skippedDurPre);
          if (result) {
            var allUpdates = preUpdates.concat(result.updates);
            if (updateSink) {
              for (var au = 0; au < allUpdates.length; au++) updateSink.push(allUpdates[au]);
            } else {
              applyUpdatesList(allUpdates);
            }
            return q;
          }
        }
      }
      return -1;
    }
    function prefixClean(ri) {
      var pr = from, sink = [];
      while (pr < ri) {
        if (from === 0 && pr === ri - 1 && pr > from && base.length) {
          var lastConvo = null;
          for (var lbc = base.length - 1; lbc >= 0; lbc--) {
            var lbm = base[lbc];
            if (!lbm) continue;
            if (lbm.role === 'user' || lbm.role === 'assistant') { lastConvo = lbm; break; }
          }
          var lastLive = src[pr];
          if (lastConvo && lastLive && messageKey(lastConvo) === messageKey(lastLive)
            && bodyCompatible(lastConvo.text, lastLive.text)) {
            if (String(lastLive.text || '').length > String(lastConvo.text || '').length) {
              sink.push(lastConvo, lastLive);
            }
            pr = ri;
            continue;
          }
        }
        var pb = blockAt(pr, ri);
        if (pb) { pr += pb; continue; }
        var pce = clippedEnd(pr, ri, true);
        if (pce > pr) { pr = pce; continue; }
        var pskip = skipBeforeDuplicateSuffix(pr, ri, sink, true);
        if (pskip > pr) { pr = pskip; continue; }
        var prole = src[pr] && src[pr].role;
        if (prole === 'user' || prole === 'assistant') return null;
        pr++;
      }
      return sink;
    }
    var reservedUpdates = null;
    for (var ci = reserveCandidates.length - 1; ci >= 0; ci--) {
      var pcUpdates = prefixClean(reserveCandidates[ci]);
      if (pcUpdates) { reserveAt = reserveCandidates[ci]; reservedUpdates = pcUpdates; break; }
    }
    limit = reserveAt >= 0 ? reserveAt : src.length;
    var out = [];
    var tailConv = [];
    var tailConvSrc = [];
    for (var tc = from; tc < src.length; tc++) {
      var tcr = src[tc] && src[tc].role;
      if (tcr === 'user' || tcr === 'assistant') { tailConv.push(src[tc]); tailConvSrc.push(tc); }
    }
    var recConv = [];
    for (var rc = 0; rc < rec.length; rc++) {
      var rcr2 = rec[rc] && rec[rc].role;
      if (rcr2 === 'user' || rcr2 === 'assistant') recConv.push(rec[rc]);
    }
    var matchP = 0;
    var maxP = Math.min(tailConv.length, recConv.length);
    for (var mp = maxP; mp >= 1 && !matchP; mp--) {
      var tailSuffix = true;
      for (var ts = 0; ts < mp; ts++) {
        var tsr = recConv[recConv.length - mp + ts], tsm = tailConv[ts];
        if (!tsr || !tsm || messageKey(tsr) !== messageKey(tsm)
          || !bodyCompatible(tsr.text, tsm.text)) { tailSuffix = false; break; }
      }
      if (tailSuffix) matchP = mp;
    }
    var protectPendingReply = false;
    if (pendingMsg && tailConv[0] && tailConv[0].role === 'assistant') {
      var leadingKnown = false;
      for (var lkr = 0; lkr < rec.length; lkr++) {
        var lkrm = rec[lkr];
        if (lkrm && lkrm.role === 'assistant' && msgEq(lkrm, tailConv[0])) { leadingKnown = true; break; }
      }
      if (!leadingKnown) protectPendingReply = true;
    }
    if (from === 0 && matchP > 0 && !protectPendingReply) {
      var recStartConv = recConv.length - matchP;
      var tailUpdates = [];
      for (var tu0 = 0; tu0 < matchP; tu0++) {
        var tsr0 = recConv[recStartConv + tu0], tsm0 = tailConv[tu0];
        if (String(tsm0.text || '').length > String(tsr0.text || '').length) tailUpdates.push(tsr0, tsm0);
      }
      for (var tu = 0; tu < tailUpdates.length; tu += 2) {
        var tur = tailUpdates[tu], tum = tailUpdates[tu + 1];
        tur.text = tum.text;
        tur.kind = tum.kind || tur.kind;
        if (typeof onUpdate === 'function') onUpdate(tur, tum);
      }
      var matchedEnd = matchP === tailConv.length ? src.length : tailConvSrc[matchP];
      var liveGaps = [], recActsAll = [], recActGaps = [];
      for (var gp = 0; gp <= matchP; gp++) liveGaps.push([]);
      for (var lg = 0; lg <= matchP; lg++) {
        var lgStart = lg === 0 ? from : tailConvSrc[lg - 1] + 1;
        var lgEnd = lg < matchP ? tailConvSrc[lg] : matchedEnd;
        for (var lgi = lgStart; lgi < lgEnd; lgi++) {
          var lgr = src[lgi] && src[lgi].role;
          if (durableRole(lgr)) liveGaps[lg].push(src[lgi]);
        }
      }
      var recConvSeen2 = 0;
      for (var rg = 0; rg < rec.length; rg++) {
        var rgr = rec[rg] && rec[rg].role;
        if (rgr === 'user' || rgr === 'assistant') { recConvSeen2++; continue; }
        if (!durableRole(rgr)) continue;
        if (recConvSeen2 >= recStartConv && recConvSeen2 <= recStartConv + matchP) {
          recActsAll.push(rec[rg]);
          recActGaps.push(recConvSeen2 - recStartConv);
        }
      }
      var recActUsed = [];
      for (var ru = 0; ru < recActsAll.length; ru++) recActUsed.push(false);
      var novelActs = [];
      for (var ng = 0; ng <= matchP; ng++) {
        var gapLive = liveGaps[ng];
        var gapRecIdx = [];
        for (var gr0 = 0; gr0 < recActsAll.length; gr0++) {
          if (recActGaps[gr0] === ng) gapRecIdx.push(gr0);
        }
        var matchCursor = 0;
        var matchedForLive = [];
        for (var na0 = 0; na0 < gapLive.length; na0++) matchedForLive.push(null);
        for (var na = 0; na < gapLive.length; na++) {
          for (var gj = matchCursor; gj < gapRecIdx.length; gj++) {
            var ra = gapRecIdx[gj];
            if (recActUsed[ra] || !msgEq(gapLive[na], recActsAll[ra])) continue;
            recActUsed[ra] = true;
            matchedForLive[na] = recActsAll[ra];
            matchCursor = gj + 1;
            break;
          }
        }
        for (var na2 = 0; na2 < gapLive.length; na2++) {
          if (matchedForLive[na2]) continue;
          var anchorAct = null;
          for (var nb = na2 + 1; nb < gapLive.length; nb++) {
            if (matchedForLive[nb]) { anchorAct = matchedForLive[nb]; break; }
          }
          var anchorRec = anchorAct || (ng < matchP ? recConv[recStartConv + ng] : null);
          if (anchorRec) {
            var markedAct = {};
            for (var maKey in gapLive[na2]) markedAct[maKey] = gapLive[na2][maKey];
            markedAct.__beforeRec = anchorRec;
            novelActs.push(markedAct);
          } else {
            novelActs.push(gapLive[na2]);
          }
        }
      }
      if (matchedEnd >= src.length) return novelActs;
      return novelActs.concat(filterRepaintTail(rec, src, matchedEnd, noPending, onUpdate));
    }
    var pos = from;
    var emittedNew = false;
    var replyPrev = prevConv;
    if (!replyPrev && (!pendingMsg || reserveAt < 0)) {
      for (var rci = rec.length - 1; rci >= 0; rci--) {
        var rcr = rec[rci] && rec[rci].role;
        if (rcr === 'user' || rcr === 'assistant') { replyPrev = rec[rci]; break; }
      }
    }
    var expectReply = !!(replyPrev && replyPrev.role === 'user' && reserveAt < 0);
    var afterNovelPendingReply = false;
    var consumedDup = false;
    while (pos < limit) {
      if (expectReply) {
        var rr = src[pos] && src[pos].role;
        if (rr === 'assistant') {
          out.push(src[pos]);
          pos++;
          emittedNew = true;
          expectReply = false;
          consumedDup = false;
          afterNovelPendingReply = !!(pendingMsg && reserveAt < 0);
          continue;
        }
        if (rr === 'user') expectReply = false;
        else {
          out.push(src[pos]);
          pos++;
          continue;
        }
      }
      if (afterNovelPendingReply) {
        if (pendingMsg && src[pos] && msgEq(src[pos], pendingMsg)) {
          out.push(src[pos]);
          pos++;
          emittedNew = true;
          expectReply = true;
          consumedDup = false;
          afterNovelPendingReply = false;
          continue;
        }
        var ar = src[pos] && src[pos].role;
        if (ar !== 'user' && ar !== 'assistant') {
          out.push(src[pos]);
          pos++;
          continue;
        }
        afterNovelPendingReply = false;
      }
      if (consumedDup) {
        var remLen = limit - pos;
        var recDupEnd = reserveAt >= 0 ? pendingIndex : rec.length;
        var maxS = Math.min(remLen, recDupEnd);
        var matchedS = 0;
        var matchedUpdates = null;
        var matchedHasConv = false;
        for (var sk = maxS; sk >= 1 && !matchedS; sk--) {
          var sameS = true;
          var pendingUpdates = [];
          var riS = recDupEnd - 1;
          for (var sx = sk - 1; sx >= 0; sx--) {
            var sm = src[pos + sx];
            while (riS >= 0) {
              var sr = rec[riS];
              if (sr && sm && messageKey(sr) === messageKey(sm)
                && bodyCompatible(sr.text, sm.text)
                && (from === 0 || String(sr.text || '') === String(sm.text || ''))) break;
              if (sr && sr.role !== 'user' && sr.role !== 'assistant') { riS--; continue; }
              sameS = false; break;
            }
            if (!sameS) break;
            if (riS < 0) { sameS = false; break; }
            var srMatched = rec[riS];
            if (String(sm.text || '').length > String(srMatched.text || '').length) pendingUpdates.push(srMatched, sm);
            riS--;
          }
          if (!sameS) continue;
          var endAss = false, suffixHasConv = false;
          for (var se = pos + sk - 1; se >= pos; se--) {
            var srole = src[se] && src[se].role;
            if (srole === 'user' || srole === 'assistant') {
              suffixHasConv = true;
              endAss = srole === 'assistant';
              break;
            }
          }
          if (endAss || !suffixHasConv) { matchedS = sk; matchedUpdates = pendingUpdates; matchedHasConv = suffixHasConv; }
        }
        if (matchedS) {
          for (var mu = 0; matchedUpdates && mu < matchedUpdates.length; mu += 2) {
            var rUpd = matchedUpdates[mu], sUpd = matchedUpdates[mu + 1];
            rUpd.text = sUpd.text;
            rUpd.kind = sUpd.kind || rUpd.kind;
            if (typeof onUpdate === 'function') onUpdate(rUpd, sUpd);
          }
          pos += matchedS;
          consumedDup = false;
          if (reserveAt < 0 || matchedHasConv) emittedNew = true;
          continue;
        }
      }
      var b = blockAt(pos);
      if (b) { pos += b; consumedDup = true; continue; }
      if (!emittedNew) {
        var ce = clippedEnd(pos, limit, reserveAt >= 0);
        if (ce > pos) { pos = ce; continue; }
        var sbd = skipBeforeDuplicateSuffix(pos, limit, null, reserveAt >= 0);
        if (sbd > pos) { pos = sbd; continue; }
      }
      if (reserveAt >= 0 && pendingMsg && pos === limit - 1) {
        var finBase = null;
        for (var fbi = base.length - 1; fbi >= 0; fbi--) {
          var fbm = base[fbi];
          if (!fbm) continue;
          if (fbm.role === 'user' || fbm.role === 'assistant') { finBase = fbm; break; }
        }
        if (finBase && src[pos] && messageKey(finBase) === messageKey(src[pos])
          && bodyCompatible(finBase.text, src[pos].text)) {
          pos = limit;
          consumedDup = false;
          continue;
        }
      }
      var emitRow = src[pos];
      var er = emitRow && emitRow.role;
      // A recorded activity row followed by a turn that is also recorded is old context being shown again.
      // Followed by a new turn it is the same command run again, and has to be kept.
      if (reserveAt < 0 && from === 0 && !emittedNew && er !== 'user' && er !== 'assistant') {
        var nextTurn = null;
        for (var nt = pos + 1; nt < src.length && !nextTurn; nt++) {
          if (src[nt] && (src[nt].role === 'user' || src[nt].role === 'assistant')) nextTurn = src[nt];
        }
        var inRecord = function (row) { return rec.some(function (r) { return msgEq(r, row); }); };
        if (nextTurn && inRecord(nextTurn) && inRecord(emitRow)) { consumedDup = false; pos++; continue; }
      }
      if (reserveAt >= 0 && pendingMsg && pos < reserveAt && er !== 'user' && er !== 'assistant') {
        var alreadyRecorded = false;
        for (var ar0 = 0; ar0 < rec.length; ar0++) {
          var r0 = rec[ar0];
          if (r0 && r0.role === er && messageKey(r0) === messageKey(emitRow)
            && bodyCompatible(r0.text, emitRow.text)) {
            if (String(emitRow.text || '').length > String(r0.text || '').length) {
              r0.text = emitRow.text;
              r0.kind = emitRow.kind || r0.kind;
              if (typeof onUpdate === 'function') onUpdate(r0, emitRow);
            }
            alreadyRecorded = true; break;
          }
        }
        if (alreadyRecorded) { consumedDup = false; pos++; continue; }
        var anchored = {};
        for (var ak in emitRow) anchored[ak] = emitRow[ak];
        anchored.__beforeRec = pendingMsg;
        anchored.__reservedPrefix = true;
        emitRow = anchored;
      }
      out.push(emitRow);
      if (er === 'user') { expectReply = true; consumedDup = false; emittedNew = true; }
      else if (er === 'assistant') { expectReply = false; consumedDup = false; emittedNew = true; }
      else { consumedDup = false; }
      pos++;
    }
    if (reservedUpdates) applyUpdatesList(reservedUpdates);
    if (reserveAt >= 0) {
      var recDur = [];
      for (var rdi = pendingIndex + 1; rdi < rec.length; rdi++) {
        var rdm = rec[rdi];
        if (!rdm) continue;
        if (rdm.role === 'user' || rdm.role === 'assistant') break;
        recDur.push(rdm);
      }
      var srcDur = [], srcRest = [], inRest = false;
      for (var sdi = reserveAt + 1; sdi < src.length; sdi++) {
        var sdm = src[sdi];
        if (!sdm) continue;
        var sdr = sdm.role;
        if (!inRest && sdr !== 'user' && sdr !== 'assistant') srcDur.push(sdm);
        else { inRest = true; srcRest.push(sdm); }
      }
      function durableCompat(tr, sm) {
        if (!tr || !sm) return false;
        if (tr.role === 'user' || tr.role === 'assistant') return false;
        if (sm.role === 'user' || sm.role === 'assistant') return false;
        if (tr.role !== sm.role) return false;
        if (messageKey(tr) !== messageKey(sm)) return false;
        if (from === 0) return bodyCompatible(tr.text, sm.text);
        return String(tr.text || '') === String(sm.text || '');
      }
      var R = recDur.length, S = srcDur.length;
      var dpM = [], dpX = [], dpC = [];
      for (var di = 0; di <= R; di++) {
        dpM[di] = []; dpX[di] = []; dpC[di] = [];
        for (var dj = 0; dj <= S; dj++) {
          dpM[di][dj] = 0; dpX[di][dj] = 0; dpC[di][dj] = '';
        }
      }
      for (var ui = 1; ui <= R; ui++) dpC[ui][0] = 'up';
      for (var lj = 1; lj <= S; lj++) dpC[0][lj] = 'left';
      for (var ii = 1; ii <= R; ii++) {
        for (var jj = 1; jj <= S; jj++) {
          var bm = -1, bx = -1, bc = '';
          function consider(m, x, c) {
            if (m > bm || (m === bm && x > bx)) { bm = m; bx = x; bc = c; }
          }
          consider(dpM[ii - 1][jj], dpX[ii - 1][jj], 'up');
          consider(dpM[ii][jj - 1], dpX[ii][jj - 1], 'left');
          if (durableCompat(recDur[ii - 1], srcDur[jj - 1])) {
            var em = dpM[ii - 1][jj - 1] + 1;
            var ex = dpX[ii - 1][jj - 1]
              + (String(recDur[ii - 1].text || '') === String(srcDur[jj - 1].text || '') ? 1 : 0);
            consider(em, ex, 'diag');
          }
          dpM[ii][jj] = bm; dpX[ii][jj] = bx; dpC[ii][jj] = bc;
        }
      }
      var matchOfSrc = [];
      for (var mk0 = 0; mk0 < S; mk0++) matchOfSrc[mk0] = null;
      var bi = R, bj = S;
      while (bi > 0 || bj > 0) {
        var choice = (bi > 0 && bj > 0) ? dpC[bi][bj] : (bi > 0 ? 'up' : 'left');
        if (choice === 'diag') {
          matchOfSrc[bj - 1] = recDur[bi - 1];
          bi--; bj--;
        } else if (choice === 'up') {
          bi--;
        } else {
          bj--;
        }
      }
      for (var sk = 0; sk < S; sk++) {
        var smk = srcDur[sk], matchedRec = matchOfSrc[sk];
        if (matchedRec) {
          if (String(smk.text || '').length > String(matchedRec.text || '').length
            && bodyCompatible(matchedRec.text, smk.text)) {
            matchedRec.text = smk.text;
            matchedRec.kind = smk.kind || matchedRec.kind;
            if (typeof onUpdate === 'function') onUpdate(matchedRec, smk);
          }
          continue;
        }
        var nextRec = null;
        for (var lk = sk + 1; lk < S; lk++) {
          if (matchOfSrc[lk]) { nextRec = matchOfSrc[lk]; break; }
        }
        if (nextRec) {
          var copy = {};
          for (var ck in smk) copy[ck] = smk[ck];
          copy.__beforeRec = nextRec;
          out.push(copy);
        } else {
          out.push(smk);
        }
      }
      for (var rr = 0; rr < srcRest.length; rr++) out.push(srcRest[rr]);
    } else {
      while (pos < src.length) out.push(src[pos++]);
    }
    return out;
  }

  // Collapse transient spinner frames in an accumulated list so live animation ticks update one
  // live status slot instead of appending dozens of dead spinner bubbles.
  function collapseTransient(list) {
    if (!Array.isArray(list) || !list.length) return [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      if (isTransientStatus(m)) {
        // Only keep a transient status at the tail; if an older transient spinner/timer was sitting
        // directly before it, replace it instead of appending a new clock tick.
        if (out.length && isTransientStatus(out[out.length - 1])) {
          out[out.length - 1] = m;
        } else {
          out.push(m);
        }
      } else {
        // A working spinner is superseded by a real message or completed summary above it. A
        // completed timer summary (for example "✻ Cooked for 46m") is kept as history.
        while (out.length && isTransientSpinner(out[out.length - 1])) out.pop();
        out.push(m);
      }
    }
    return out;
  }

  // Detect interactive picker/menu options in a slice of rows.
  // Matches either cursor-prefixed choices ("❯ 1. Sonnet" / "  2. Opus" / "❯ Yes" / "  No")
  // or numbered choices ("[1] ...", "1. ...") when at least 2 options are contiguous.
  function parsePicker(rows, startIdx) {
    var best = null;
    var i = Math.max(0, startIdx || 0);
    while (i < rows.length) {
      var t = String((rows[i] && rows[i].text) || '');
      var cur = /^[ \t]*([\u276f\u203a\u25b8])(?:\s+(.*))$/.exec(t);
      var num = /^[ \t]*(?:([\u276f\u203a\u25b8])\s+)?((?:\d+[.)]|\[\d+\])\s+\S.*)$/.exec(t);
      if (!cur && !num) { i++; continue; }
      // Start scanning a contiguous option group (allowing single blank rows between options).
      var opts = [];
      var selected = -1;
      // If the cursor is not on the first option (e.g. "  Sonnet\n❯ Opus\n  Haiku"), collect
      // indented sibling options immediately above `i` before walking downward.
      if (cur) {
        var back = [];
        for (var b = i - 1; b >= Math.max(0, i - 6); b--) {
          var bline = String((rows[b] && rows[b].text) || '');
          if (!bline.trim()) continue;
          var bm = /^[ \t]{2,}(\S.*)$/.exec(bline);
          if (!bm) break;
          var bt = bm[1].trim();
          if (isFooter(bline) || /[:?]$/.test(bt) || /^cd:\s/i.test(bt) || /^[<\u2039]/.test(bt) || /^\/[a-z0-9_:-]+/i.test(bt)) break;
          var bc = classify(bline);
          if (bc.kind !== 'body' && bc.kind !== 'blank') break;
          back.unshift({ text: bt, row: rowNum(rows[b], b) });
        }
        for (var bi = 0; bi < back.length; bi++) opts.push(back[bi]);
      }
      var j = i;
      var sawCursor = false;
      var sawNumbered = false;
      while (j < rows.length) {
        var rowObj = rows[j];
        var line = String((rowObj && rowObj.text) || '');
        if (!line.trim()) {
          // Allow blank line only if next line is also an option
          var nextLine = j + 1 < rows.length ? String((rows[j + 1] && rows[j + 1].text) || '') : '';
          if (/^[ \t]*(?:[\u276f\u203a\u25b8]\s+\S|(?:\d+[.)]|\[\d+\])\s+\S)/.test(nextLine)) { j++; continue; }
          break;
        }
        var mCur = /^[ \t]*([\u276f\u203a\u25b8])\s+(.*)$/.exec(line);
        var mNum = /^[ \t]*(?:([\u276f\u203a\u25b8])\s+)?((?:\d+[.)]|\[\d+\])\s+\S.*)$/.exec(line);
        var mIndented = opts.length > 0 && /^[ \t]{2,}(\S.*)$/.exec(line);
        if (mCur) {
          sawCursor = true;
          if (/^(?:\d+[.)]|\[\d+\])\s/.test(mCur[2])) sawNumbered = true;
          if (selected < 0) selected = opts.length;
          opts.push({ text: mCur[2].trim(), row: rowNum(rowObj, j) });
          j++;
        } else if (mNum) {
          sawNumbered = true;
          if (mNum[1] && selected < 0) { sawCursor = true; selected = opts.length; }
          opts.push({ text: mNum[2].trim(), row: rowNum(rowObj, j) });
          j++;
        } else if (mIndented && !isFooter(line) && !/^cd:\s/i.test(mIndented[1]) && !/^[<\u2039]/.test(mIndented[1]) && !/^\/[a-z0-9_:-]+/i.test(mIndented[1])) {
          // Sibling option without cursor (only valid if we already saw a cursor or numbered option, and not a status/leaf/slash row)
          opts.push({ text: mIndented[1].trim(), row: rowNum(rowObj, j) });
          j++;
        } else {
          break;
        }
      }
      if (opts.length >= 2 && (sawCursor || sawNumbered)) {
        best = { options: opts, selected: selected < 0 ? 0 : selected, startIdx: i, endIdx: j };
      }
      i = Math.max(i + 1, j);
    }
    return best;
  }

  // THE TERMINAL'S OWN FURNITURE. Rows the app paints for itself and repaints on every frame are not
  // conversation, and the feed used to record one "message" per distinct repaint (HAR-39: 348 segments on a
  // gateway session, 74 of them the cd/session status line and 74 the permissions footer):
  //   - the status footer      "cd: <dir> · session: <id> ◌ Led ✎ Rename"
  //   - the permissions footer "⏵⏵ bypass permissions on (shift+tab to cycle) ... Weekly usage 41%"
  //                            (two glyphs; the single ⏵ is still the user's prompt lead)
  //   - an empty prompt line   ">", "❯", "›" with nothing typed after it
  //   - a rounded-corner panel "╭──╮ ... ╰──╯" (the welcome box); square-corner ┌ └ tables stay content
  // These are matched by SHAPE, never by position, so a real message that happens to sit low on the screen
  // survives and a footer that scrolled up is still recognised.
  var FURNITURE = [
    /^\s*cd:\s.*·\s*session:\s/,
    /^\s*(?:⏵⏵|⏸⏸?)\s/,
    /^\s*[>❯›⏵]\s*$/,
  ];
  function isFurniture(text) {
    var t = String(text || '');
    for (var i = 0; i < FURNITURE.length; i++) if (FURNITURE[i].test(t)) return true;
    return false;
  }
  // A FRAMED PANEL is a real box: a top border "╭…╮", a bottom border "╰…╯" within PANEL_MAX_ROWS rows, and
  // every row between them starting with a box side (│ ╎ ┃). Only that exact shape is furniture. Anything
  // else that merely starts with ╭ - tree art, a diagram, an unclosed box, a box that never closes in range -
  // is content and goes through normal segmentation untouched, so a stray ╭ costs nothing.
  var PANEL_MAX_ROWS = 60;
  var PANEL_OPEN = /^\s*╭.*╮\s*$/;
  var PANEL_CLOSE = /^\s*╰.*╯\s*$/;
  var PANEL_SIDE = /^\s*[│╎┃]/;

  // Remove framed panels from the joined rows. Candidate rows are only DROPPED once the close is found; any
  // blank row, row without a side, real turn marker (⏺, ❯, > with text - none starts with a side), or a
  // bound overrun abandons the candidate and every row stays exactly where it was.
  function dropFramedPanels(joined) {
    var out = [];
    for (var j = 0; j < joined.length; j++) {
      if (PANEL_OPEN.test(joined[j].text)) {
        var close = -1;
        var limit = Math.min(joined.length - 1, j + PANEL_MAX_ROWS);
        for (var k = j + 1; k <= limit; k++) {
          var t = joined[k].text;
          if (PANEL_CLOSE.test(t)) { close = k; break; }
          if (!PANEL_SIDE.test(t)) break;
        }
        if (close >= 0) { j = close; continue; }
      }
      out.push(joined[j]);
    }
    return out;
  }

  // THE APP DOES NOT ALWAYS DRAW A TOOL ROW'S BULLET. It blinks to a space every 600 ms while the tool runs,
  // and a finished read/search group has none at all. Such a row sits at indent 2 like prose, so it was
  // folded into the message above it. Three shapes give it away, all after a blank row: the group's own
  // expand hint, a known call that is the whole row, or a result gutter directly under it.
  var EXPAND_HINT = /\(ctrl\+o to expand\)\s*$/;
  var BARE_CALL = new RegExp('^ {2}' + TOOL_NAMES + '\\(.*\\)\\s*$');
  var RESULT_GUTTER = /^ {2}\u23bf/;
  // A result row the app is still writing to: it opens with a waiting word, or its last line is nothing but
  // the shell's elapsed-time counter or an agent's count of hidden steps. Output that quotes a time is not.
  var UNFINISHED = new RegExp('^\\u23bf\\s*(?:Running|Waiting|Initializing|In progress)\\u2026'
    + '|\\n(?:[~+]\\d+ lines )?\\((?:(?:\\d+[dhms] ?)+(?:\\u00b7 timeout [^)]*)?|timeout [^)]*)\\)(?: [\\d.]+ ?[KMG]?B)?$'
    + '|\\n\\+\\d+ more tool uses?\\b[^\\n]*$', 'i');
  function lostBullet(joined, j) {
    var text = joined[j].text;
    if (!/^ {2}[^\s\u23bf\u2514\u251c\u2502]/.test(text) || (j > 0 && joined[j - 1].text.trim() !== '')) return false;
    if (EXPAND_HINT.test(text) || BARE_CALL.test(text)) return true;
    for (var k = j + 1; k < joined.length && joined[k].text.trim() !== ''; k++) {
      if (RESULT_GUTTER.test(joined[k].text)) return true;
    }
    return false;
  }
  // One glyph for the bullet: the app draws a different one per platform, and a lost one has to come back
  // as the same text it had before.
  var BULLET = '\u23fa';

  // Scrolled up into history, the app floats a pill over the last conversation row, centred on the screen.
  // Only the position tells it from a reply that quotes it: centred, with no turn below it (the task list
  // can be). Returns where it is, or null.
  var SCROLL_PILL = /(?:^|\s)(?:Jump to bottom|\d+ new messages?)(?: \([^)]*\))? \u2193(?=\s|$)/;
  // Characters a terminal draws two columns wide.
  var WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/g;
  function findScrollPill(rows, cols) {
    var sandwich = findComposerSandwich(rows), end = sandwich ? sandwich.start : rows.length;
    for (var i = end - 1; i >= Math.max(0, end - 30); i--) {
      var t = String((rows[i] && rows[i].text) || ''), m = SCROLL_PILL.exec(t);
      if (!m) {
        if (isFurniture(t)) continue;
        var below = classify(t).kind;
        if (below === 'user' || below === 'assistant' || below === 'toolcall' || below === 'tool' || below === 'thought') return null;
        continue;
      }
      var words = m[0].trim(), at = m.index + m[0].length - words.length;
      var before = t.slice(0, at), want = Math.floor((cols - words.length - 2) / 2) + 1;
      // A double-width character is one character of text over two columns.
      var col = at + (before.match(WIDE) || []).length;
      if (cols ? Math.abs(col - want) > 2 : /\S\s?$/.test(before)) return null;
      return { row: i, text: (before + ' '.repeat(words.length) + t.slice(at + words.length)).replace(/\s+$/, '') };
    }
    return null;
  }

  function segmentRows(rows) {
    var joined = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r) continue;
      if (r.wrapped && joined.length) {
        joined[joined.length - 1].text += r.text;
      } else {
        joined.push({ text: String(r.text || ''), dim: !!r.dim, italic: !!r.italic });
      }
    }
    joined = dropFramedPanels(joined);
    var out = [];
    var cur = null;
    for (var j = 0; j < joined.length; j++) {
      var item = joined[j];
      var text = item.text;
      if (isFurniture(text)) { if (cur) { out.push(cur); cur = null; } continue; }
      if (lostBullet(joined, j)) text = BULLET + text.slice(1);
      var c = classify(text, item);
      if (c.kind === 'assistant' || c.kind === 'toolcall') {
        text = text.replace(/^(\s*)\u25cf/, '$1' + BULLET);
        c.lead = c.lead === '\u25cf' ? BULLET : c.lead;
        if (EXPAND_HINT.test(text)) c.kind = 'toolcall';
      }
      if (c.kind === 'rule') { if (cur) { out.push(cur); cur = null; } continue; }
      // A footer widget is never body: it would otherwise extend whichever message it lands under.
      if (isFooter(text)) { if (cur) { out.push(cur); cur = null; } continue; }
      if (c.kind === 'blank') { if (cur) cur.lines.push(''); continue; }
      if (c.kind === 'body' || (c.styled && cur && cur.role === 'thought')) {
        if (cur) { cur.lines.push(text); continue; }
        // Body with nothing open (a screen that started mid-message): open an unattributed one rather than
        // dropping the text, so a phone never shows less than the terminal does.
        cur = { role: c.styled ? 'thought' : 'text', lead: '', lines: [text] };
        continue;
      }
      if (cur) out.push(cur);
      cur = { role: c.kind, lead: c.lead, lines: [text] };
    }
    if (cur) out.push(cur);
    for (var n = 0; n < out.length; n++) {
      var m = out[n];
      while (m.lines.length && m.lines[m.lines.length - 1].trim() === '') m.lines.pop();
      var kind = blockKind(m.lines.join('\n'));
      m.kind = kind;
      m.text = kind === 'table'
        ? m.lines.join('\n').replace(/[ \t]+$/, '')
        : m.lines.map(function (l) {
            return l.replace(/^[ \t]+/, '').replace(/[ \t]{6,}/g, '    ');
          }).join('\n').trim();
      if (kind === 'table') m.text = m.text.replace(/^\n+/, '').trimEnd();
      m.index = n;
    }
    return out.filter(function (m) { return m.text !== ''; });
  }

  function inspectScreen(rows, bufType, cols) {
    var list = Array.isArray(rows) ? rows : [];
    var pill = findScrollPill(list, cols);
    if (pill) {
      list = list.slice();
      list[pill.row] = Object.assign({}, list[pill.row], { text: pill.text });
    }
    var kind = (typeof bufType === 'string')
      ? (bufType === 'alternate' ? 'alternate' : 'normal')
      : bufferKind(bufType);

    var sw = findComposerSandwich(list);
    var bodyEnd = sw ? sw.start : list.length;

    var chrome = {
      prompt: null,
      statusLines: [],
      leafBar: null,
      spinner: null,
      completions: [],
      picker: null,
      footerTasks: null,
      scrolledBack: !!pill,
    };

    if (sw) {
      var promptParts = [];
      for (var p = sw.promptStart; p <= sw.promptEnd; p++) {
        var pt = String((list[p] && list[p].text) || '');
        if (p === sw.promptStart) pt = pt.replace(/^[ \t]*[\u276f\u23f5\u203a]\s?/, '');
        else pt = pt.replace(/^[ \t]+/, '');
        promptParts.push(pt.replace(/\s+$/, ''));
      }
      chrome.prompt = {
        row: rowNum(list[sw.promptStart], sw.promptStart),
        text: promptParts.join('\n').trim(),
      };
    }

    // Scan chrome rows (below composer sandwich if present, otherwise bottom rows for footers/leafBar/picker).
    var chromeFrom = sw ? (sw.ruleEnd + 1) : Math.max(0, list.length - 18);
    var slashCompRe = /^[ \t]*(?:[\u276f\u203a\u25b8\u2022]\s+)?(\/[a-z0-9_:-]+(?:\s+.*)?)$/i;
    var pickerRows = [];

    // Without a composer sandwich, check if a bare slash prompt line ("❯ /...") sits near the bottom
    // with no assistant/tool turn after it, so bare completion menus can still populate chrome.completions.
    var barePromptIdx = -1;
    if (!sw) {
      for (var bp = list.length - 1; bp >= chromeFrom; bp--) {
        var bpt = String((list[bp] && list[bp].text) || '');
        if (/^[ \t]*[\u276f\u23f5\u203a]\s*\/\S*/.test(bpt)) { barePromptIdx = bp; break; }
        var bpk = classify(bpt).kind;
        if (bpk === 'assistant' || bpk === 'toolcall') break;
      }
      if (barePromptIdx >= 0 && !chrome.prompt) {
        chrome.prompt = {
          row: rowNum(list[barePromptIdx], barePromptIdx),
          text: String(list[barePromptIdx].text || '').replace(/^[ \t]*[\u276f\u23f5\u203a]\s?/, '').trim(),
        };
      }
    }

    for (var idx = chromeFrom; idx < list.length; idx++) {
      var r = list[idx];
      if (!r) continue;
      var raw = String(r.text || '');
      var trimmed = raw.trim();
      if (!trimmed) continue;
      var rIdx = rowNum(r, idx);

      if (!chrome.leafBar) {
        var lb = parseLeafBar(raw, rIdx, cols, r && r.inv);
        if (lb) { chrome.leafBar = lb; continue; }
      }
      if (FOOTER_TASKS_RE.test(raw)) {
        chrome.footerTasks = trimmed;
        continue;
      }
      if (SPINNER.test(raw)) {
        chrome.spinner = trimmed;
        continue;
      }
      if (classify(raw).kind === 'rule') continue;

      if (sw) {
        var cm = slashCompRe.exec(raw);
        if (cm) {
          chrome.completions.push({ text: cm[1].trim(), row: rIdx });
          continue;
        }
        pickerRows.push({ i: rIdx, text: raw, wrapped: !!r.wrapped });
        if (!isFooter(raw)) chrome.statusLines.push(trimmed);
      } else {
        if (idx === barePromptIdx) continue;
        if (kind === 'alternate' || (barePromptIdx >= 0 && idx > barePromptIdx)) {
          var acm = slashCompRe.exec(raw);
          if (acm) {
            chrome.completions.push({ text: acm[1].trim(), row: rIdx });
            continue;
          }
        }
        // Without a composer sandwich, only collect genuine footer/picker/status rows at the bottom.
        if (isFooter(raw)) continue;
        pickerRows.push({ i: rIdx, text: raw, wrapped: !!r.wrapped });
      }
    }

    // Look for an interactive picker either inside post-composer chrome or in the bottom rows of an
    // alternate-screen / permission-prompt screen (where no composer sandwich is drawn).
    var tailOffset = Math.max(0, list.length - 18);
    var pickerCandidate = sw ? pickerRows : list.slice(tailOffset);
    var pk = parsePicker(pickerCandidate, 0);
    if (pk) {
      // If there's no composer sandwich on normal screen, only accept the picker when it is at the very tail
      // (not followed by assistant/status turns) and has an explicit cursor glyph (❯/›/▸) or alt-screen.
      var validTailPicker = true;
      if (!sw && kind === 'normal') {
        var tailAfter = pickerCandidate.slice(pk.endIdx);
        var hasFollowTurn = tailAfter.some(function (x) {
          var k = classify(x && x.text).kind;
          return k === 'assistant' || k === 'toolcall' || k === 'user';
        });
        var hasCursor = pickerCandidate.slice(pk.startIdx, pk.endIdx).some(function (x) {
          return /^[ \t]*[\u276f\u203a\u25b8]\s+/.test(String((x && x.text) || ''));
        });
        validTailPicker = !hasFollowTurn && hasCursor;
      }
      if (validTailPicker) {
        chrome.picker = { options: pk.options, selected: pk.selected };
        // Exclude a trailing inline picker from message segmentation so "❯ 1. Yes" never renders
        // as a fake sent user bubble before the user taps an option.
        if (!sw && (tailOffset + pk.startIdx) < bodyEnd) {
          bodyEnd = tailOffset + pk.startIdx;
        }
        // Remove picker option lines from statusLines when both appeared in post-composer chrome.
        if (sw && chrome.statusLines.length) {
          var optTexts = pk.options.map(function (o) { return o.text; });
          chrome.statusLines = chrome.statusLines.filter(function (line) {
            var stripped = line.replace(/^[\u276f\u203a\u25b8]\s+/, '').trim();
            return optTexts.indexOf(stripped) < 0 && optTexts.indexOf(line) < 0;
          });
        }
      }
    }

    var msgRows = list.slice(0, bodyEnd);
    var messages = segmentRows(msgRows);

    // Also inspect message footers & active spinner from the full row list when not already found in chrome.
    if (!chrome.footerTasks) {
      for (var fi = list.length - 1; fi >= Math.max(0, list.length - 18); fi--) {
        var ft = String((list[fi] && list[fi].text) || '');
        if (FOOTER_TASKS_RE.test(ft)) { chrome.footerTasks = ft.trim(); break; }
      }
    }
    if (!chrome.spinner && messages.length) {
      for (var mi = messages.length - 1; mi >= 0; mi--) {
        if (isTransientSpinner(messages[mi])) { chrome.spinner = messages[mi].text; break; }
        if (messages[mi].role !== 'status') break;
      }
    }

    return {
      kind: kind,
      messages: messages,
      chrome: chrome,
    };
  }

  function segment(rows) {
    return inspectScreen(rows, 'normal').messages;
  }

  // Which messages get a SENDER LABEL. A messaging view labels a run of turns from one speaker once: the
  // phone showed "TAB-5BEC" five times in a column, which is noise on the smallest screen. This returns the
  // same message objects with `showWho` set, so the caller keeps one source of truth for order and content.
  function grouped(msgs) {
    var out = [], prev = null, seenReal = false;
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      // Anything above the FIRST recognised message is the tail of a turn whose header scrolled off - often
      // the agent's own reasoning. It is kept (the phone never shows less than the terminal) but it is
      // CONTEXT, not a message the agent sent you, so the renderer styles it as such and never labels it.
      var role0 = m.role || 'text';
      var isContext = !seenReal && role0 === 'text';
      if (role0 !== 'text') seenReal = true;
      // A RUN is one speaker's turn. Tool calls, tool results, and thought traces are part of the agent's
      // turn, so they stay under the same speaker run without repeating the session label on every card.
      var who = m.role || 'text';
      var speaker = (who === 'tool' || who === 'toolcall' || who === 'thought') ? 'assistant' : who;
      var showWho = who !== 'text' && speaker !== prev;
      out.push({ role: m.role, lead: m.lead, text: m.text, lines: m.lines, index: m.index,
                 kind: m.kind || 'text',
                 showWho: showWho && !isContext, context: isContext });
      if (who !== 'text') prev = speaker;
    }
    return out;
  }

  // What kind of surface is this buffer? The alternate screen is a TUI (vim, an agent's full-screen mode):
  // its rows are a canvas, not a conversation, so the phone must fall back to the plain terminal.
  function bufferKind(buffer) {
    try { return (buffer && buffer.type === 'alternate') ? 'alternate' : 'normal'; } catch (e) { return 'normal'; }
  }

  // What KIND of block is this message? Only one distinction matters on a phone: a BOX TABLE must not be
  // word-wrapped.
  var BOX = /^\s*[\u2500-\u257f]/;
  function blockKind(text) {
    var lines = String(text || '').split('\n'), box = 0, nonEmpty = 0;
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      nonEmpty++;
      if (BOX.test(lines[i])) box++;
    }
    if (nonEmpty < 2) return 'text';
    return (box / nonEmpty) >= 0.5 ? 'table' : 'text';
  }

  function summarize(messages) {
    var counts = { user: 0, assistant: 0, tool: 0, toolcall: 0, thought: 0, status: 0, text: 0 };
    for (var i = 0; i < messages.length; i++) counts[messages[i].role] = (counts[messages[i].role] || 0) + 1;
    return counts;
  }

  // THE SEGMENTER AND THE PAGE ARE ONE BUILD. The page decides how to read a leaf carousel out of these
  // rows, and this file is what reads it; a page from one build with a segmenter from another silently
  // draws the old parse as if it were current - merged chips, taps on the wrong leaf, and no error
  // anywhere. The page refuses leaf chips unless this matches its own stamp, so the two can never drift.
  var BUILD = '2026-12-24-thread-history';

  global.MuxThreads = {
    BUILD: BUILD,
    // Can this copy parse the leaf carousel by geometry? Declared as a capability, not sniffed from the
    // function body: an old build has no parseLeafCarousel at all and must never be asked to guess.
    carousel: true,
    segment: segment,
    inspectScreen: inspectScreen,
    collapseTransient: collapseTransient,
    isTransientStatus: isTransientStatus,
    messageKey: messageKey,
    messageCompatible: messageCompatible,
    staleFrame: staleFrame,
    continueRecord: continueRecord,
    durableRole: durableRole,
    mergeLeadingTurns: mergeLeadingTurns,
    filterRepaintTail: filterRepaintTail,
    classify: classify,
    bufferKind: bufferKind,
    blockKind: blockKind,
    summarize: summarize,
    chromeStart: chromeStart,
    grouped: grouped,
    LEAD: LEAD,
  };
})(window);
