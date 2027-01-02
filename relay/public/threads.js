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
    // Inbound peer-bus messages are their own turn; without this boundary the header was absorbed by the
    // open thought/status above and a later transient-status cleanup could drop substantive content.
    peer:     ['→'],
  };
  var RULE = ['─', '━', '═', '▁', '▔'];
  // Legacy screen mirror / durable-store compaction markers (structured Live and Archive Transcript
  // already emit these kinds). Keep the boundary/summary as its own turn so it can never be merged into
  // the assistant prose beside it.
  var SCREEN_COMPACTION_MARK = /^\s*(?:context compacted|conversation compacted|conversation summarized)\b/i;
  var SCREEN_COMPACTION_PREAMBLE = /^\s*This session is being continued from a previous conversation\b/i;
  // The activity line ("✢ Boogieing…", "✽ Noodling…", "⠋ Running tests… (12s)") is a STATUS message, not body.
  // It is not a fixed glyph list - the app cycles stars, Braille spinners, and quadrant glyphs - and the tell
  // is its SHAPE: a spinner glyph + text ending with an ellipsis or an interrupt hint.
  var SPINNER_GLYPH_RE = /^[\s]*[\u2722\u2727\u2733\u2735\u2736\u273a\u273b\u273c\u273d\u2217\u2800-\u28ff\u25dc-\u25df\u25f4-\u25f7\u25d0-\u25d3]\s+\S/;
  var SPINNER = /^\s*(?:[\u2722\u2727\u2733\u2735\u2736\u273a\u273b\u273c\u273d\u2217\u2800-\u28ff\u25dc-\u25df\u25f4-\u25f7\u25d0-\u25d3]\s+.*(?:\u2026|\.\.\.|\((?:esc|ctrl\+c)\s+to\s+interrupt\b)|.*\((?:esc|ctrl\+c)\s+to\s+interrupt\b)/i;
  // Some live TUI frames animate the activity word behind an ASCII star or middle dot, e.g.
  // "* Pontificating…     28  74 0" or "* Waddling… thinking with high effort 938 in · …". Require the
  // capitalized single activity word ending in an ellipsis AND an independent activity-chrome tail
  // (numeric counters/telemetry/thinking hint/end-of-line), so a markdown warning ("* Note… this is
  // substantive") is never reclassified as spinner chrome.
  var SPINNER_DOT_RE = /^\s*[*\u00b7]\s+[A-Z][A-Za-z-]*(?:\u2026|\.\.\.)(?:\s*$|\s*[\d\s()·.*✶✢✽✳✻✺∗…]+$|\s*.*(?:\b\d+\s+in\s*·|thinking with|tok\/s|\b\d+(?:\.\d+)?[kKmM]?\s+tokens\b|\b\d+(?:\.\d+)?[smhkKmM]?\s+total\b|\b\d+h\s+\d+m\s+total\b|\(\d+s\b))/;
  function isSpinnerLine(text) {
    var t = String(text || '');
    return SPINNER.test(t) || SPINNER_DOT_RE.test(t);
  }
  // Explicit thought-trace headers emitted by agent TUIs.
  var THOUGHT_HEADER = /^\s*(?:(?:\u2234|\ud83d\udcad)\s*\S*|(?:[\u23fa\u25cf\u25cb]\s+)?(?:Thinking(?:\u2026|\.\.\.|:|\s*[\u00b7.:]\s*~?\s*\d|\s*~?\s*\d+\s*(?:tokens?|tok\/s|s|m|h|total)\b)|Thought\s+for\s+\d|Reasoning:))/i;
  // Tool invocation headers (e.g. "⏺ Bash(ping -n 3 host)", "● Update(main.cpp)").
  var TOOLCALL_RE = /^\s*[\u23fa\u25cf\u25cb]\s+(?:(?:Bash|Read|Edit|Update|Write|MultiEdit|Grep|Glob|WebFetch|WebSearch|Agent|Task|Skill|NotebookEdit|TodoWrite|ListDir|ViewFile|RunCommand|Search)\b|[A-Z][A-Za-z0-9_.-]{1,32}\()/;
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
    if (SCREEN_COMPACTION_MARK.test(raw)) return { kind: 'compaction_boundary', indent: indent, lead: ch };
    if (SCREEN_COMPACTION_PREAMBLE.test(raw)) return { kind: 'compaction_summary', indent: indent, lead: ch };
    // A SPINNER row starts a status message no matter its glyph, so it can never extend the turn above it.
    if (isSpinnerLine(raw)) return { kind: 'status', indent: indent, lead: ch };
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

  // Gateway status/footer rows are painted by the app, not said by the agent. They change every tick
  // (elapsed seconds, token counts, context percentages). If one of these lands inside a message, its
  // text and key mutate on every repaint. Shape-only matching here; callers gate it to the bottom chrome
  // zone so telemetry quoted inside a real message is never removed.
  // Anchored full telemetry tail shape (tok/s + total). The bottom chrome gate requires independent
  // multi-blank separation, so quoted telemetry inside a message paragraph is still preserved.
  var GATEWAY_STATS_RE = /^\s*(?:[A-Za-z0-9_.-]+\s+)?(?:\d+\s+)?\d+(?:\.\d+)?[kKmM]?\s+in\s*·\s*\d+(?:\.\d+)?[kKmM]?\s+out\s*·\s*context\s+\d+(?:\.\d+)?[kKmM]?\/\d+(?:\.\d+)?[kKmM]?\s*\(\d+%\)\s*·\s*\d+(?:\.\d+)?[kKmM]?\s+left\s*·\s*\d+(?:\.\d+)?\s+tok\/s\s+(?:\d+(?:\.\d+)?(?:[smh]\s+total|m\s+total)|\d+h\s+\d+m\s+total)/;
  var GATEWAY_FLEET_RE = /^\s*·\s*(?:(?:working|idle|busy|waiting|done|error)\s+\d+\s+\S+|(?:working|idle|busy|waiting|done|error)\s*$)/;
  var GATEWAY_LEAFBAR_RE = /^\s*(?:·\s*)?(?:(?:[A-Za-z0-9_.-]+\s+)?\d+\s+\S+|\[?Leaf\s+\d+\s*:\s*\S+\]?|[A-Za-z0-9_.-]+)\s*·\s*…\s+\d/;
  function isGatewayFooterRow(text) {
    var t = String(text || '');
    return GATEWAY_STATS_RE.test(t) || GATEWAY_FLEET_RE.test(t) || GATEWAY_LEAFBAR_RE.test(t);
  }
  // Telemetry remainder inside a spinner body is trimmed/wrapped by segmentation and may no longer have
  // the leading alignment spaces, so match the core shape loosely there (never in message content).
  function isTelemetryRemainder(text) {
    var c = collapseWs(text);
    if (!/\d+(?:\.\d+)?[kKmM]?\s+in\s*·\s*\d+(?:\.\d+)?[kKmM]?\s+out\s*·/.test(c)) return false;
    return /\(\d+%\)/.test(c) || /\bleft\b/.test(c) || /tok\/s/.test(c) || /\btotal\b/.test(c);
  }
  function stripGatewayFooterLines(text) {
    return String(text || '').split('\n').filter(function (line) {
      return line.trim() && !isGatewayFooterRow(line);
    }).join('\n').trim();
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
    var lines = String(m.text || '').split('\n');
    var head = lines[0] || '';
    if (!isSpinnerLine(head) && !/\((?:esc|ctrl\+c)\s+to\s+interrupt/i.test(head)) return false;
    // A spinner frame may carry no substantive body. Redraw counter remnants separated by a multi-row
    // blank gap are chrome; a genuine continuation line (including numeric-only content immediately
    // under the spinner) still vetoes dropping it.
    var blankRun = 0;
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i];
      if (!line.trim()) { blankRun++; continue; }
      if (isGatewayFooterRow(line) || isTelemetryRemainder(line)) { blankRun = 0; continue; }
      if (blankRun >= 2 && /^[\s\d()·*✶✢✽✳✻✺∗∗…]+$/.test(line)) { blankRun = 0; continue; }
      return false;
    }
    return true;
  }

  // Collapse transient spinner frames in an accumulated list so live animation ticks update one
  // live status slot instead of appending dozens of dead spinner bubbles.
  function collapseTransient(list) {
    if (!Array.isArray(list) || !list.length) return [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      if (isTransientSpinner(m)) {
        // Only keep a transient spinner at the tail; if an older transient spinner was sitting
        // directly before it (or earlier before a completed turn), drop the older one.
        if (out.length && isTransientSpinner(out[out.length - 1])) {
          out[out.length - 1] = m;
        } else {
          out.push(m);
        }
      } else {
        // A real message or completed summary (e.g. "✻ Cooked for ...") supersedes any prior
        // transient spinner directly above it.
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

  function segmentRows(rows) {
    var joined = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r) continue;
      if (r.wrapped && joined.length
          && String(joined[joined.length - 1].text || '').trim() !== ''
          && !/^[ \t]*[⏺●○❯⏵›⏎⎿└✻✳✢✽✺∴💭→]/.test(String(r.text || ''))) {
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
      var c = classify(text, item);
      if (c.kind === 'rule') { if (cur) { out.push(cur); cur = null; } continue; }
      if (c.kind === 'compaction_boundary' || c.kind === 'compaction_summary') {
        if (cur) { out.push(cur); cur = null; }
        cur = { role: 'compaction', lead: '', lines: [text], compactKind: c.kind };
        continue;
      }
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
      m.kind = m.compactKind || kind;
      m.text = kind === 'table'
        ? m.lines.join('\n').replace(/[ \t]+$/, '')
        : m.lines.map(function (l) {
            return l.replace(/^[ \t]+/, '').replace(/[ \t]{6,}/g, '    ');
          }).join('\n').trim();
      if (kind === 'table') m.text = m.text.replace(/^\n+/, '').trimEnd();
      if (/(?:…|\.\.\.)?\s*\d+\s+earlier lines hidden/i.test(m.text)) m.clipped = true;
      m.index = n;
    }
    out = joinAssistantFragments(out);
    for (var jn = 0; jn < out.length; jn++) out[jn].index = jn;
    return out.filter(function (m) { return m.text !== ''; });
  }

  function inspectScreen(rows, bufType, cols) {
    var list = Array.isArray(rows) ? rows : [];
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
      if (isGatewayFooterRow(raw)) continue;
      if (FOOTER_TASKS_RE.test(raw)) {
        chrome.footerTasks = trimmed;
        continue;
      }
      if (isSpinnerLine(raw)) {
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
        pickerRows.push({ i: rIdx, text: raw, wrapped: !!r.wrapped, absIdx: idx });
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
        pickerRows.push({ i: rIdx, text: raw, wrapped: !!r.wrapped, absIdx: idx });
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
        var pickerContext = [];
        var startObj = pickerCandidate[pk.startIdx];
        var startListIdx = list.indexOf(startObj);
        if (startListIdx < 0 && startObj && typeof startObj.absIdx === 'number') startListIdx = startObj.absIdx;
        if (startListIdx < 0 && !sw) startListIdx = tailOffset + pk.startIdx;
        // Identity covers the complete visible prompt block, not just a short fixed tail: a command line
        // can sit above many unchanged continuation rows. Keep the row text verbatim (internal and leading
        // whitespace is meaningful, e.g. quoted argv); skip only dynamic chrome/status rows.
        var contextFloor = Math.max(0, (startListIdx >= 0 ? startListIdx : list.length) - 300);
        if (startListIdx >= 0) {
          for (var pc = startListIdx - 1; pc >= contextFloor; pc--) {
            var pcRow = list[pc];
            var pcRaw = String((pcRow && pcRow.text) || '');
            if (!pcRaw.trim()) continue;
            if (isFooter(pcRaw) || isGatewayFooterRow(pcRaw) || isSpinnerLine(pcRaw)
              || FOOTER_TASKS_RE.test(pcRaw) || classify(pcRaw).kind === 'rule'
              || parseLeafBar(pcRaw, rowNum(pcRow, pc), cols, pcRow && pcRow.inv)) continue;
            pickerContext.unshift(pcRaw);
          }
        }
        chrome.picker = {
          options: pk.options,
          selected: pk.selected,
          context: pickerContext.length ? pickerContext : null,
        };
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
    // Bottom chrome gate: identify the contiguous suffix of shape-matched chrome rows in the bottom
    // widget band (last 4 non-empty rows), then check separation once at the TOP of that chrome run.
    // This handles multi-row telemetry+fleet blocks and preserves quoted telemetry inside a message
    // body separated by a single blank paragraph.
    var bottomDrop = {};
    var neIdx = [];
    for (var bb = msgRows.length - 1; bb >= 0 && neIdx.length < 4; bb--) {
      var btxt = String((msgRows[bb] && msgRows[bb].text) || '');
      if (btxt.trim()) neIdx.push(bb);
    }
    var chromeCount = 0;
    for (var ci = 0; ci < neIdx.length; ci++) {
      var ciText = String((msgRows[neIdx[ci]] && msgRows[neIdx[ci]].text) || '');
      if (isGatewayFooterRow(ciText) || parseLeafBar(ciText, rowNum(msgRows[neIdx[ci]], neIdx[ci]), cols)) chromeCount++;
      else break;
    }
    if (chromeCount) {
      var topChrome = neIdx[chromeCount - 1];
      var pv = topChrome - 1;
      while (pv >= 0 && !String((msgRows[pv] && msgRows[pv].text) || '').trim()) pv--;
      // Full-height bottom widget band needs positive evidence (a multi-row chrome run such as telemetry
      // + fleet/leafbar); a single adjacent telemetry-shaped line in an answer stays content.
      var fullHeight = msgRows.length >= 20 && topChrome >= msgRows.length - 3 && chromeCount >= 2;
      var sep = pv < 0 || (topChrome - pv) >= 3 || fullHeight;
      if (sep) for (var di = 0; di < chromeCount; di++) bottomDrop[neIdx[di]] = true;
    }
    if (Object.keys(bottomDrop).length) {
      msgRows = msgRows.filter(function (r, idx) { return !bottomDrop[idx]; });
    }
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

  // ---- shared history merge (HAR-56 live duplicate fix) -------------------------------------------
  // Both the page's Live observation and the relay's persisted thread store use this single merge rule.
  // The agent TUI repaints in place with mutable status/progress rows. Matching on the mutable first line
  // alone made the overlap collapse to 0 every tick, appending the whole visible screen again and again.
  function collapseWs(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }
  function stripLeadGlyph(s) {
    return String(s || '').replace(/^[ \t]*[●∴⎿→❯⏵›⏺○⏎└✻✳✢✽✺💭•·]\s*/, '');
  }
  var PROGRESS_BASH_RE = /^(Running|Ran|Reading|Read|Searching|Searched|Listing|Listed|Writing|Wrote|Editing|Edited|Testing|Tested|Fetching|Fetched)\s+\d+\s+(?:bash\s+commands?|commands?|files?|searches?|tests?|directories|dirs?|matches|results|tasks?)(?:…|\.\.\.)?(?:\s*\([^)]*\))?$/i;
  function progressFamily(text) {
    var m = PROGRESS_BASH_RE.exec(collapseWs(stripLeadGlyph(text)));
    if (!m) return '';
    var v = m[1].toLowerCase();
    if (v === 'running' || v === 'ran') return 'run';
    if (v === 'reading' || v === 'read') return 'read';
    if (v === 'searching' || v === 'searched') return 'search';
    if (v === 'listing' || v === 'listed') return 'list';
    if (v === 'writing' || v === 'wrote') return 'write';
    if (v === 'editing' || v === 'edited') return 'edit';
    if (v === 'testing' || v === 'tested') return 'test';
    if (v === 'fetching' || v === 'fetched') return 'fetch';
    return v;
  }
  // HAR-60: the thought's BODY, whichever way the TUI wrapped its header on this repaint. The header
  // ("∴ Thinking · ~N tokens") is chrome: the same thought shows as "∴ Thinking · ~2 tokens\n\nreport."
  // one frame and "∴ Thinking · ~2 tokens    report." (body on the header line) the next. Keying on the
  // text after the header unifies both; an empty body leaves only the header for the __hdr__ key.
  // One unified header strip for EVERY prefixed form (glyph or not): "Thinking…", "Thinking · ~N tokens",
  // "Thinking: body", "Thought for 3s" / "Thought for 1m 23s", "Reasoning: body". Metric counters require
  // a unit so an inline numeric body ("∴ Thinking · ~2 tokens  1. Check") keeps its "1.".
  function stripThoughtHeaderLine(ln) {
    var s = String(ln || '');
    // Optional bullet leader ([●⏺○] + space) is accepted BEFORE either a ∴/💭 marker or a bare header
    // ("● Thinking…", "● Thought for 3s", "⏺ Reasoning:", "● ∴ Thinking…"), so bullet-led thoughts keep
    // the same body/canonical key as their glyph-less and ∴ forms across ticks/transitions.
    var lead = /^\s*(?:[●⏺○]\s+)?/.exec(s);
    var rest = s.slice(lead ? lead[0].length : 0);
    var glyphThought = /^(?:\u2234|\ud83d\udcad)\s*/.exec(rest);
    var headerLike = /^(?:Thinking(?:\u2026|\.\.\.|:|\s*[·.:]\s*~?\s*\d|\s*~?\s*\d+\s*(?:tokens?|tok\/s|s|m|h|total)\b)|Thought\s+for\s+\d|Reasoning:)/i.test(rest);
    if (glyphThought) {
      s = rest.slice(glyphThought[0].length);
    } else if (headerLike) {
      s = rest;   // bullet-led or glyph-less header
    } else {
      return ln;   // an ordinary body line (or a bullet-led non-header line)
    }
    s = s.replace(/^\s+/, '');   // headers may be indented (detection allows leading whitespace)
    var t = /^Thinking(?:\u2026|\.\.\.|:)?/i.exec(s);
    if (t) {
      s = s.slice(t[0].length);
      var metric = /^(?:\s*[·.:]?\s*~?\s*\d+(?:\.\d+)?\s*(?:tokens?|tok\/s|s|m|h|left|total)\b)+/i;
      var m = metric.exec(s);
      if (m) s = s.slice(m[0].length);
      return s;
    }
    var tf = /^Thought\s+for\s+(?:\d+(?:\.\d+)?\s*[smh]\b(?:\s*\d+\s*[smh]\b)*)/i.exec(s);
    if (tf) return s.slice(tf[0].length);
    var rr = /^Reasoning:/i.exec(s);
    if (rr) return s.slice(rr[0].length);
    return s;   // glyph followed by ordinary body text
  }
  function thoughtBody(text) {
    var t = String(text || '');
    var lines = t.split('\n');
    var seenHeader = false;
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!seenHeader) {
        var stripped = stripThoughtHeaderLine(ln);
        if (stripped !== ln) { seenHeader = true; ln = stripped; }
      }
      out.push(ln);
    }
    return collapseWs(out.join(' '));
  }
  function canonicalKey(m) {
    var role = (m && m.role) || 'text';
    var text = String((m && m.text) || '');
    if (role === 'thought') {
      var body = thoughtBody(text);
      if (body) return 'thought|' + body;
      var hdr = collapseWs(stripLeadGlyph((text.split('\n')[0]) || ''));
      hdr = hdr.replace(/\b\d+(?:\.\d+)?\s*(?:s|m|h|tokens?|tok\/s|left|total)\b/gi, '')
               .replace(/~?\s*[·.:]\s*~?/g, ' ')
               .replace(/(?:\u2026|\.\.\.)+/g, '')
               .replace(/\s+/g, ' ').trim();
      return 'thought|__hdr__|' + hdr;
    }
    var norm = collapseWs(stripLeadGlyph(text));
    var fam = role === 'assistant' ? progressFamily(norm) : '';
    if (fam) norm = '__progress__|' + fam;
    return role + '|' + norm;
  }
  function textForMatch(m) {
    var role = (m && m.role) || 'text';
    var text = String((m && m.text) || '');
    if (role === 'thought') {
      var body = thoughtBody(text);
      if (body) return body;
    }
    return collapseWs(stripLeadGlyph(text)).replace(/(?:…|\.\.\.)$/, '');
  }
  function isClippedFragment(m) {
    if (!m) return false;
    if (m.clipped === true) return true;
    return /(?:…|\.\.\.)?\s*\d+\s+earlier lines hidden/i.test(String(m.text || ''));
  }
  function clippedFragmentText(m) {
    return collapseWs(stripLeadGlyph(String((m && m.text) || '')
      .replace(/(?:…|\.\.\.)?\s*\d+\s+earlier lines hidden/ig, '')));
  }
  function slotMatches(recMsg, liveMsg, opts) {
    if (!recMsg || !liveMsg) return false;
    var rr = recMsg.role || 'text', lr = liveMsg.role || 'text';
    // Unmarked top clipping: a zero-scrollback repaint can cut the top lines off an open thought/tool/
    // assistant reply, leaving an unled text fragment at row 0. If the fragment is contained in the
    // recorded message, align it to that message (safeUpdateMessage keeps the fuller recorded text).
    if (opts && opts.isHead && lr === 'text' && !liveMsg.lead && rr !== 'user' && rr !== 'peer') {
      var bHead = textForMatch(liveMsg);
      if (bHead.length >= 16) {
        var aHead = textForMatch(recMsg);
        if (aHead && aHead.indexOf(bHead) >= 0) return true;
        if (rr === 'thought' && aHead && aHead.length >= 16 && bHead.indexOf(aHead) >= 0) return true;
      }
    }
    if (rr !== lr) return false;
    if (canonicalKey(recMsg) === canonicalKey(liveMsg)) return true;
    // A header-only active thought (∴ Thinking… Ns · ~N tokens) becomes the same thought once its first
    // body line streams in. Only accept this transition for an aligned tail slot.
    if (rr === 'thought' && lr === 'thought' && opts && opts.isTail) {
      var rk = canonicalKey(recMsg), lk = canonicalKey(liveMsg);
      var rHdr = rk.indexOf('thought|__hdr__|') === 0, lHdr = lk.indexOf('thought|__hdr__|') === 0;
      if (rHdr !== lHdr) return true;
    }
    // Prefix extension is only safe for the still-open tail message of a streamable role; settled messages
    // match their full substantive content (canonical key) exactly - EXCEPT for a streamable message whose
    // repaint clipped its tail mid-word (HAR-60: "…JoinedLibra" vs "…JoinedLibrary at head /93…"): one
    // normalised text being a prefix of the other proves the same slot when the shared opening is at least
    // PREFIX_KIN_MIN characters (a bare "● Leaf" / "● Leaf 21's" is far too short to match this way).
    var a = textForMatch(recMsg), b = textForMatch(liveMsg);
    var streamable = rr === 'assistant' || rr === 'thought' || rr === 'tool' || rr === 'status';
    if (opts && opts.isTail && streamable) {
      if (a && b) {
        if (a === b) return true;
        var shorterT = a.length <= b.length ? a : b, longerT = a.length <= b.length ? b : a;
        if (shorterT.length >= 4 && longerT.indexOf(shorterT) === 0) return true;
      }
    }
    if (streamable && prefixKin(a, b)) return true;
    if (rr === 'assistant' && progressFamily(recMsg.text || '') && progressFamily(recMsg.text || '') === progressFamily(liveMsg.text || '')) return true;
    if (opts && opts.isHead && rr === 'text' && !liveMsg.lead && b.length >= 16 && a.indexOf(b) >= 0) return true;
    return false;
  }
  var PREFIX_KIN_MIN = 24;
  var REANCHOR_WINDOW = 400;
  function prefixKin(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    var shorter = a.length <= b.length ? a : b, longer = a.length <= b.length ? b : a;
    if (shorter.length < PREFIX_KIN_MIN) return false;
    if (longer.indexOf(shorter) !== 0) return false;
    // A clipped repaint stops MID-WORD ("…JoinedLibra" vs "…JoinedLibrary at head /93…"). Require the
    // cut to land inside a word: two distinct settled replies that share a 24+ char opening up to a
    // space boundary ("● Fix the sound every frame now" vs "● Fix the sound every frame now and more")
    // are not proof of the same slot; a mid-word cut is the specific clipping shape HAR-60 repairs.
    var last = shorter.charAt(shorter.length - 1), next = longer.charAt(shorter.length);
    return /[A-Za-z0-9]/.test(last) && /[A-Za-z0-9]/.test(next);
  }
  // Streaming growth: the live copy is strictly an extension of the recorded copy. Safe to update in
  // place even when the message is not the tail (e.g. a run-summary status follows the reply).
  function growthMatch(recMsg, liveMsg) {
    if (!recMsg || !liveMsg) return false;
    var rr = recMsg.role || 'text', lr = liveMsg.role || 'text';
    if (rr !== lr) return false;
    if (rr !== 'assistant' && rr !== 'thought' && rr !== 'tool' && rr !== 'status') return false;
    var a = textForMatch(recMsg), b = textForMatch(liveMsg);
    if (!a || !b) return false;
    return a.length >= 4 && b.length > a.length && b.indexOf(a) === 0;
  }
  function firstLineKey(m) {
    var t = String((m && m.text) || '');
    var nl = t.indexOf('\n');
    return collapseWs(stripLeadGlyph(nl < 0 ? t : t.slice(0, nl)));
  }
  // Non-prefix rewrites are ambiguous (a same-opening body can be a different settled turn), so they
  // are preserved as separate turns. Only monotonic prefix growth updates a turn in place.
  function isSpinnerDebris(m) {
    if (!m) return false;
    var role = m.role || 'text';
    if (role === 'user' || role === 'peer') return false;
    var t = String(m.text || '').trim();
    if (!t) return false;
    var sawGlyph = false, sawLine = false, nonEmpty = 0;
    var lines = t.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var s = lines[i].trim();
      if (!s) continue;
      sawLine = true;
      nonEmpty++;
      // Debris must START with a Unicode spinner glyph; ASCII markdown bullets/arithmetic stay content.
      if (i === 0 && !/^[✶✢✽✳✻✺∗…\u2722-\u273d]/.test(s)) return false;
      if (!/^[\s\d()✶✢✽✳✻✺∗…\u2722-\u273d]+$/.test(s)) return false;
      if (/[✶✢✽✳✻✺∗\u2722-\u273d]/.test(s)) sawGlyph = true;
    }
    return sawLine && sawGlyph && nonEmpty === 1;
  }
  function sanitizeMessage(m) {
    if (!m || !String(m.text || '').trim()) return null;
    if (isTransientSpinner(m)) return null;
    if (isSpinnerDebris(m)) return null;
    // HAR-60: a thought whose whole body is a dot ("∴ Thinking · ~1 tokens\n\n.") is a live TUI tick,
    // not something the reader needs - it only ever produced noise bubbles.
    if ((m.role || 'text') === 'thought') {
      var tb = thoughtBody(m.text);
      if (tb && tb.length <= 3 && tb.replace(/[.\s…·]+/g, '').length === 0) return null;
    }
    return m;
  }
  // HAR-60: the streaming TUI splits ONE assistant reply into separate "● ..." text blocks around its
  // presentation-only thinking tick ("∴ Thinking · ~1 tokens" whose body is just ".") whenever the model
  // emits text -> thinking -> text in the same response. Live rows caught it mid-stream: "● v1.4" then
  // the tick then "● consolidated spec is in place ...", which rendered as bare "Leaf"/"Leaf 21's"/"v1.4"
  // bubbles plus repeated Thinking groups. ONLY a body-less or dot-only tick counts as ephemeral: any
  // real words - however short ("report.", "Do not deploy") - are reasoning and stay, blocking the join.
  // Tiny-token threshold for a header-only thinking tick ("∴ Thinking · ~1 tokens").
  var EPHEMERAL_MAX_TOKENS = 8;
  function thoughtTokenCount(text) {
    // The tilde is optional: TUIs emit both "~273 tokens" and "273 tokens".
    var m = /~?\s*(\d+(?:\.\d+)?)\s*tokens?\b/i.exec(String(text || ''));
    return m ? Number(m[1]) : NaN;
  }
  function isEphemeralThought(m) {
    if (!m || (m.role || 'text') !== 'thought') return false;
    var tb = thoughtBody(m.text);
    if (!tb) {
      // Header-only: ONLY a genuine tiny-token tick is ephemeral. "∴ Thinking…", "∴ Thought for 3s" and
      // collapsed high-token headers ("~273 tokens") are real thoughts and block fragment joins.
      var c = thoughtTokenCount(m.text);
      return isFinite(c) && c <= EPHEMERAL_MAX_TOKENS;
    }
    return tb.length <= 3 && tb.replace(/[.\s…·]+/g, '').length === 0;
  }
  // A header-only thought that is a TRANSIENT streaming placeholder rather than a completed collapsed
  // thought: a tiny-token tick (<= 8) or an active "Thinking…"/"Thinking:" header with no token count.
  // "Thought for Ns", "Reasoning:" and counted collapsed headers ("Thinking · ~273 tokens") are settled
  // thoughts and are never treated as transient.
  function isTransientStreamingHeader(m) {
    if (!m || (m.role || 'text') !== 'thought' || thoughtBody(m.text)) return false;
    if (isEphemeralThought(m)) return true;
    var t = String(m.text || '');
    if (/Thought\s+for\s+\d/i.test(t) || /Reasoning:/i.test(t)) return false;
    if (isFinite(thoughtTokenCount(t))) return false;
    return /Thinking/i.test(t);
  }
  // HAR-60: assistant-fragment join. Join two assistant messages ONLY when ephemeral thinking ticks are
  // the ONLY thing between them (after HAR-60 drops those ticks they are adjacent). A substantive
  // thought, a tool/toolcall, a user/peer turn, or two plain neighbours with no tick at all keeps them
  // separate ("● Approval" then "● Phone" is two turns, not one split reply).
  function joinAssistantFragments(msgs) {
    var out = [], i = 0;
    while (i < msgs.length) {
      var m = msgs[i];
      if (!m || (m.role || 'text') !== 'assistant') { out.push(m); i++; continue; }
      // A torn message is never a join candidate: its glyph is fused to the next render's text.
      if (isTornMessage(m)) { out.push(m); i++; continue; }
      var work = m, j = i + 1;
      for (;;) {
        var k = j, ticks = 0;
        while (k < msgs.length && isEphemeralThought(msgs[k])) { ticks++; k++; }
        if (!ticks || k >= msgs.length) break;
        var cont = msgs[k];
        if (!cont || (cont.role || 'text') !== 'assistant') break;
        if (isTornMessage(cont)) break;   // never strip/join a garbled continuation
        var rest = String(cont.text || '').replace(/^[ \t]*[●⏺○]\s*/, '').replace(/^[ \t]+/, '');
        if (!rest.trim()) break;
        var joined = String(work.text || '').replace(/[ \t]+$/, '') + ' ' + rest;
        var upd = { text: joined, kind: blockKind(joined) };
        if (Array.isArray(work.lines)) upd.lines = joined.split('\n');
        if (work.clipped || cont.clipped) upd.clipped = true;
        work = Object.assign({}, work, upd);
        j = k + 1;
      }
      out.push(work);
      i = j;
    }
    return out;
  }
  function safeUpdateMessage(target, incoming) {
    var t = String(target.text || ''), i = String(incoming.text || '');
    if (!i.trim()) return target;
    if (i.length < t.length) {
      var ic = i.replace(/(?:…|\.\.\.)$/, '');
      if (ic && (t.indexOf(ic) === 0 || collapseWs(t).indexOf(collapseWs(ic)) >= 0)) return target;
      if (/(?:…|\.\.\.)?\s*\d+\s+earlier lines hidden/i.test(i)) return target;
    }
    var tr = target.role || 'text', ir = incoming.role || 'text';
    if (tr !== ir && ir === 'text' && !incoming.lead) {
      var fullBody = textForMatch(target);
      var newBody = collapseWs(stripLeadGlyph(i));
      if (tr === 'thought' && fullBody && newBody.indexOf(fullBody) === 0) {
        // Header scrolled off and body grew: preserve the recorded thought header/role, replace body.
        var hdr = String(t).split('\n')[0] || '';
        return Object.assign({}, target, { text: hdr + '\n\n' + i, kind: incoming.kind || target.kind || 'text' });
      }
      if (fullBody && fullBody.indexOf(newBody) >= 0) return target;   // clipped subset: keep full recorded text
    }
    if (t === i && (target.kind || 'text') === (incoming.kind || target.kind || 'text')) return target;
    return Object.assign({}, target, {
      text: i,
      kind: incoming.kind || target.kind || 'text',
      lead: target.lead || incoming.lead || '',
    });
  }
  function trimHistory(msgs, keep, keepChars) {
    var total = 0;
    for (var i = 0; i < msgs.length; i++) total += String(msgs[i].text || '').length;
    var cut = 0;
    while (cut < msgs.length && (msgs.length - cut > keep || total > keepChars)) {
      total -= String(msgs[cut].text || '').length;
      cut++;
    }
    return cut ? msgs.slice(cut) : msgs;
  }
  // HAR-60: repair a stored history NON-DESTRUCTIVELY. Repeated turns are ambiguous (a genuine
  // Continue -> OK exchange repeated four times is indistinguishable from frame pollution by content
  // alone), so repairHistory NEVER deletes a message by key, count or repetition. It only:
  //   1. joins assistant fragments split around a tiny thinking tick (same rule as a fresh frame), and
  //   2. drops presentation-only transient chrome (spinner debris, dot-only 1-token ticks).
  // A polluted legacy store is cleaned by an explicit archive+reset of its file, not guessed here.
  // repairHistory does NOT persist anything itself; thread-store backs up the raw store (verified)
  // before writing a changed result.
  function repairHistory(msgs) {
    if (!Array.isArray(msgs)) return [];
    // Join stored assistant fragments BEFORE sanitize drops their dot tick, so the persisted store is
    // treated exactly like a fresh frame ("● Leaf 21's" + tick + "● fixed-build ...").
    var raw = [];
    for (var r = 0; r < msgs.length; r++) {
      if (msgs[r] && String(msgs[r].text || '').trim()) raw.push(msgs[r]);
    }
    raw = joinAssistantFragments(raw);
    var out = [];
    for (var c = 0; c < raw.length; c++) {
      var m = sanitizeMessage(raw[c]);
      if (!m) continue;
      out.push(m);
    }
    out._dropped = msgs.length - out.length;
    return out;
  }
  // Does a later frame corroborate a frame that was held pending (it had NO overlap with the record)?
  // Positive evidence only: an EXACT canonical-key match of a substantive message (>= 24 chars), or an
  // exact contiguous run of >= 2 canonical keys.
  // A frame painted mid-repaint interleaves two renders: a role glyph is immediately followed by the
  // other render's character instead of its usual space ("●iLeafe21'sour screen", "→ePeer replydfrom").
  // No well-formed message does that (a glyph is always followed by a space or end of line).
  function isTornMessage(m) {
    var t = String((m && m.text) || '').replace(/^\s+/, '');
    return /^[●⏺○∴💭⎿❯→✻▪▸][^\s]/u.test(t);
  }
  function isTornFrame(live) {
    for (var i = 0; i < live.length; i++) if (isTornMessage(live[i])) return true;
    return false;
  }
  function mergeHistory(rec, rawLive, opts) {
    opts = opts || {};
    var keep = opts.keep || 2000;
    var keepChars = opts.keepChars || 1000000;
    var nextId = typeof opts.nextId === 'function' ? opts.nextId : (function () { var n = 0; return function () { return 'm' + (++n); }; })();
    var changed = false;
    var base = [];
    var srcRec = Array.isArray(rec) ? rec : [];
    for (var ri = 0; ri < srcRec.length; ri++) {
      var clean = sanitizeMessage(srcRec[ri]);
      if (!clean) { changed = true; continue; }
      if (clean !== srcRec[ri]) changed = true;
      base.push(clean);
    }
    var live = [];
    var raw = Array.isArray(rawLive) ? rawLive : [];
    for (var li = 0; li < raw.length; li++) {
      var lm = sanitizeMessage(raw[li]);
      if (lm) live.push(lm);
    }
    // Torn-frame messages are never recorded from a single observation: they are staged on a
    // non-serialized _pending list for reference only and never pre-appended to the record. A clean
    // live frame is always merged against the ORIGINAL recorded history (see below).
    var pending = [];
    if (Array.isArray(srcRec._pending)) {
      for (var pi = 0; pi < srcRec._pending.length; pi++) {
        var pm = sanitizeMessage(srcRec._pending[pi]);
        if (pm) pending.push(pm);
      }
    }
    if (!live.length) {
      var trimmed0 = trimHistory(base, keep, keepChars);
      if (trimmed0.length !== base.length) changed = true;
      if (pending.length) trimmed0._pending = pending.map(function (x) {
        return { id: x.id, role: x.role || 'text', lead: x.lead || '', text: String(x.text || ''), kind: x.kind || 'text' };
      });
      return { msgs: trimmed0, changed: changed, overlap: 0, liveStart: 0, appended: 0, updated: 0 };
    }
    // _pending is never pre-appended: a corroborating clean frame already carries those messages in
    // their true position (pre-appending could destroy an overlap and duplicate the window).
    pending = [];
    var M = live.length;
    function computeFound(bArr) {
      var Rb = bArr.length;
      var f = { k: 0, liveStart: 0 };
      // Pass 1: strict/normalized suffix-prefix (skip 0).
      for (var k = Math.min(Rb, M); k >= 1; k--) {
        var ok = true;
        for (var i = 0; i < k; i++) {
          if (!slotMatches(bArr[Rb - k + i], live[i], { isHead: i === 0, isTail: i === M - 1 })) { ok = false; break; }
        }
        if (ok) { f = { k: k, liveStart: 0 }; break; }
      }
      // Pass 1b: streaming-growth extensions in an otherwise exact frame. Growth in an INTERIOR slot
      // needs BOTH a corroborating multi-slot window (kg >= 2) AND a substantive recorded body
      // (>= 24 chars); only the true live tail may grow from a short prefix ("Working on it").
      if (!f.k) {
        for (var kg = Math.min(Rb, M); kg >= 1; kg--) {
          var grew = 0, okG = true;
          for (var ig = 0; ig < kg; ig++) {
            if (slotMatches(bArr[Rb - kg + ig], live[ig], { isHead: ig === 0, isTail: ig === M - 1 })) continue;
            var tailSlot = ig === M - 1;
            var canGrow = growthMatch(bArr[Rb - kg + ig], live[ig])
              && (tailSlot || (kg >= 2 && textForMatch(bArr[Rb - kg + ig]).length >= PREFIX_KIN_MIN));
            if (canGrow) { grew++; continue; }
            okG = false; break;
          }
          if (okG && grew > 0) { f = { k: kg, liveStart: 0 }; break; }
        }
      }
      // Pass 2: leading clipped fragment skip (window scrolled mid-message) only when the fragment is
      // proven to belong to the specific recorded message immediately before the aligned overlap.
      if (!f.k && M >= 2 && isClippedFragment(live[0])) {
        var fragText = clippedFragmentText(live[0]);
        for (var k2 = Math.min(Rb, M - 1); k2 >= 1; k2--) {
          var prevIdx = Rb - k2 - 1;
          if (prevIdx < 0) continue;
          var prevNorm = collapseWs(stripLeadGlyph(String((bArr[prevIdx] && bArr[prevIdx].text) || '')));
          if (!fragText || fragText.length < 16 || prevNorm.indexOf(fragText) < 0) continue;
          var ok2 = true;
          for (var i2 = 0; i2 < k2; i2++) {
            if (!slotMatches(bArr[Rb - k2 + i2], live[1 + i2], { isHead: i2 === 0, isTail: 1 + i2 === M - 1 })) { ok2 = false; break; }
          }
          if (!ok2) continue;
          if (k2 === 1) {
            var tailNorm = textForMatch(live[1]);
            if (tailNorm.length < 24) continue;
          }
          f = { k: k2, liveStart: 1 };
          break;
        }
      }
      return f;
    }
    var R = base.length;
    var found = computeFound(base);
    // P1a: a header-only TRANSIENT streaming thought at the recorded TAIL ("∴ Thinking · ~1 tokens",
    // "∴ Thinking…") is captured before its body/dot paints; when a later frame no longer carries it,
    // suffix-prefix overlap would fail at k=0 and append the WHOLE screen again. Runs only as a FALLBACK
    // after the unmodified base failed every pass AND the live frame is not torn: strip trailing
    // transient streaming headers and adopt the trimmed base ONLY when it actually aligns with live
    // (suffix-prefix k >= 1) or empties an all-header-only base. Settled collapsed thoughts
    // ("∴ Thought for 12s", "∴ Thinking · ~273 tokens", "Reasoning:") are never treated as transient,
    // so torn frames, scroll-backs and unrelated screens never delete recorded thoughts.
    if (!found.k && !isTornFrame(live)) {
      var hdrStart = base.length;
      while (hdrStart > 0 && isTransientStreamingHeader(base[hdrStart - 1])) hdrStart--;
      if (hdrStart < base.length) {
        var cand = base.slice(0, hdrStart);
        // Delegate to the full matcher: Pass 1, Pass 1b's kg>=2 + >=24-char growth proof, and Pass 2's
        // clipped-leading-fragment provenance all still return k = 0 on scroll-backs/unrelated frames.
        var candFound = cand.length ? computeFound(cand) : { k: 0, liveStart: 0 };
        if (cand.length === 0 || candFound.k > 0) {
          base = cand;
          R = base.length;
          changed = true;
          found = candFound;
        }
      }
    }
    var out = base.slice();
    var updated = 0, appended = 0, staged = null;
    function stageMsg(sm) {
      if (!staged) staged = [];
      staged.push({ id: sm.id != null ? sm.id : nextId(), role: sm.role || 'text', lead: sm.lead || '', text: String(sm.text || ''), kind: sm.kind || 'text' });
    }
    if (found.k) {
      for (var iu = 0; iu < found.k; iu++) {
        var idx = R - found.k + iu;
        var src = live[found.liveStart + iu];
        if (isTornMessage(src)) continue;   // torn text never overwrites a recorded slot
        var upm = safeUpdateMessage(out[idx], src);
        if (upm !== out[idx]) { out[idx] = upm; updated++; }
      }
      for (var ia = found.liveStart + found.k; ia < M; ia++) {
        var nm = live[ia];
        // Torn-frame guard BEFORE committing new messages: a garbled remainder is held pending, never
        // appended, even when the frame had a valid suffix-prefix overlap. STOP at the first torn slot
        // (break, not continue): appending a later clean message past a skipped garbled one would leave
        // a gap in out and make the next clean frame fail to overlap (duplicating the whole frame).
        if (isTornMessage(nm)) { stageMsg(nm); break; }
        out.push({ id: nm.id != null ? nm.id : nextId(), role: nm.role || 'text', lead: nm.lead || '', text: String(nm.text || ''), kind: nm.kind || 'text' });
        appended++;
      }
    } else if (R === 0) {
      // First observation of an empty record: it IS the baseline (torn messages are still never recorded;
      // stop at the first torn slot so the recorded prefix stays gap-free).
      for (var b0 = 0; b0 < M; b0++) {
        var bm = live[b0];
        if (isTornMessage(bm)) { stageMsg(bm); break; }
        out.push({ id: bm.id != null ? bm.id : nextId(), role: bm.role || 'text', lead: bm.lead || '', text: String(bm.text || ''), kind: bm.kind || 'text' });
        appended++;
      }
    } else {
      // No overlap. Ignore a frame when it is an EXACT contiguous run already recorded (same canonical
      // keys in order) - a repeated or scrolled-back window carries nothing new. Otherwise hold it
      // PENDING instead of writing it; nothing recorded is ever deleted or rewritten on speculation.
      var allKnown = false;
      if (R > 0 && M > 0 && M <= R) {
        var scanFrom = Math.max(0, R - REANCHOR_WINDOW);
        for (var sp = R - M; sp >= scanFrom; sp--) {
          var same = true;
          for (var si2 = 0; si2 < M; si2++) {
            if (canonicalKey(base[sp + si2]) !== canonicalKey(live[si2])) { same = false; break; }
          }
          if (same) { allKnown = true; break; }
        }
      }
      if (!allKnown) {
        if (isTornFrame(live)) {
          // A torn frame is never written into the record on one observation: held PENDING, discarded
          // unless the next frame corroborates it slot by slot. History is never deleted/truncated.
          for (var ja = 0; ja < M; ja++) stageMsg(live[ja]);
        } else {
          // A well-formed new observation with no overlap is a genuine new screen/window: append it whole.
          for (var jb = 0; jb < M; jb++) {
            var nm3 = live[jb];
            out.push({ id: nm3.id != null ? nm3.id : nextId(), role: nm3.role || 'text', lead: nm3.lead || '', text: String(nm3.text || ''), kind: nm3.kind || 'text' });
            appended++;
          }
        }
      }
    }
    var trimmed = trimHistory(out, keep, keepChars);
    if (trimmed.length !== out.length) changed = true;
    if (updated || appended) changed = true;
    if (staged) trimmed._pending = staged;
    return { msgs: trimmed, changed: changed, overlap: found.k, liveStart: found.liveStart, appended: appended, updated: updated, staged: staged ? staged.length : 0 };
  }
  // Reconcile the relay's authoritative history with what this page observed while it was open. They are
  // independent observations: the relay may be ahead, the page may hold an older prefix the relay missed,
  // or the page may be a newer continuation. Find a proven overlap in either direction; never blindly
  // concatenate both lists. If there is no overlap, keep server history active and preserve the unmatched
  // local material separately (orphans) rather than overwriting either.
  function reconcileHistory(serverRaw, localRaw, opts) {
    opts = opts || {};
    var nextId = typeof opts.nextId === 'function' ? opts.nextId : (function () { var n = 0; return function () { return 'r' + (++n); }; })();
    var server = [], local = [];
    var sarr = Array.isArray(serverRaw) ? serverRaw : [];
    var larr = Array.isArray(localRaw) ? localRaw : [];
    // repairHistory runs the fragment join BEFORE sanitize (which drops the dot tick), so both sides must
    // be handed the RAW lists - pre-sanitizing here would strip local tick thoughts first and leave a
    // pre-HAR-60 local list unjoined while the repaired server is joined, breaking alignment.
    server = repairHistory(sarr);
    local = repairHistory(larr);
    if (!server.length) return { msgs: local, orphans: [], overlap: 0, direction: 'local-only' };
    if (!local.length) return { msgs: server, orphans: [], overlap: 0, direction: 'server-only' };
    function strictPair(a, b) { return canonicalKey(a) === canonicalKey(b); }
    function fragmentContainedIn(fragMsg, fullMsg) {
      if (!isClippedFragment(fragMsg)) return false;
      var frag = clippedFragmentText(fragMsg);
      if (frag.length < 16) return false;
      var full = collapseWs(stripLeadGlyph(textForMatch(fullMsg)));
      return !!full && full.indexOf(frag) >= 0;
    }
    function unmarkedFragmentContainedIn(fragMsg, fullMsg) {
      if (!fragMsg || (fragMsg.role || 'text') !== 'text' || fragMsg.lead) return false;
      var frag = textForMatch(fragMsg);
      if (!frag || frag.length < 16) return false;
      var full = collapseWs(stripLeadGlyph(textForMatch(fullMsg)));
      return !!full && full.indexOf(frag) >= 0;
    }
    function compatiblePair(a, b) {
      if (strictPair(a, b)) return true;
      var ra = a.role || 'text', rb = b.role || 'text';
      if (ra === 'user' || ra === 'peer' || rb === 'user' || rb === 'peer') return false;
      if (fragmentContainedIn(a, b) || fragmentContainedIn(b, a)) return true;
      if (unmarkedFragmentContainedIn(a, b) || unmarkedFragmentContainedIn(b, a)) return true;
      if (ra !== rb) return false;
      if (['assistant', 'thought', 'tool', 'status'].indexOf(ra) < 0) return false;
      var ta = textForMatch(a), tb = textForMatch(b);
      if (ta && tb) {
        var shorter = ta.length <= tb.length ? ta : tb, longer = ta.length <= tb.length ? tb : ta;
        if (shorter.length >= 4 && longer.indexOf(shorter) === 0) return true;
      }
      if (growthMatch(a, b) || growthMatch(b, a)) return true;
      return slotMatches(a, b, { isTail: true });
    }
    // Cross-source matching is strict except for the last (still-open) message of the overlap, where a
    // proven streaming extension is allowed and the fuller body is retained.
    function seqAt(a, aStart, b, bStart, len, allowFuzzyLast) {
      for (var i = 0; i < len; i++) {
        if (strictPair(a[aStart + i], b[bStart + i])) continue;
        var trueTail = i === len - 1 && aStart + i === a.length - 1 && bStart + i === b.length - 1;
        if (allowFuzzyLast && trueTail && compatiblePair(a[aStart + i], b[bStart + i])) continue;
        return false;
      }
      return true;
    }
    function mergePair(srv, loc) {
      var st = String(srv.text || ''), lt = String(loc.text || '');
      var sClip = isClippedFragment(srv), lClip = isClippedFragment(loc);
      var sNorm = sClip ? clippedFragmentText(srv) : collapseWs(stripLeadGlyph(st));
      var lNorm = lClip ? clippedFragmentText(loc) : collapseWs(stripLeadGlyph(lt));
      function typed(m) { return ((m.role || 'text') !== 'text') || !!m.lead; }
      var pick;
      // Clipping preference comes first: a complete source wins over a clipped one when it contains the
      // clipped side's known substantive text, regardless of raw length or equal normalized fragments.
      if (sClip && !lClip) {
        pick = (!sNorm || (lNorm && lNorm.indexOf(sNorm) >= 0)) ? loc : (lt.length >= st.length ? loc : srv);
      } else if (lClip && !sClip) {
        pick = (!lNorm || (sNorm && sNorm.indexOf(lNorm) >= 0)) ? srv : (lt.length >= st.length ? loc : srv);
      } else if (sNorm && lNorm && sNorm === lNorm) {
        if (typed(loc) && !typed(srv)) pick = loc;
        else if (typed(srv) && !typed(loc)) pick = srv;
        else pick = lt.length >= st.length ? loc : srv;
      } else if (sNorm && lNorm && sNorm.indexOf(lNorm) >= 0) {
        pick = srv;
      } else if (sNorm && lNorm && lNorm.indexOf(sNorm) >= 0) {
        pick = loc;
      } else {
        pick = lt.length >= st.length ? loc : srv;
      }
      return Object.assign({}, pick, {
        id: loc.id != null ? loc.id : srv.id,
        role: pick.role || srv.role || loc.role || 'text',
        lead: pick.lead || srv.lead || loc.lead || '',
        kind: pick.kind || srv.kind || loc.kind || 'text',
      });
    }
    // Clipped-head alignment: local[0] may be the visible tail of some server[start] (phone opened
    // mid-session). Find that server slot, verify the following local messages align by index, keep local
    // IDs, and append any newer local continuation after the server history.
    function clippedHeadAlign(srv, loc) {
      if (!loc.length || !srv.length) return null;
      var l0 = loc[0];
      for (var start = 0; start < srv.length; start++) {
        var fragOk = isClippedFragment(l0) ? fragmentContainedIn(l0, srv[start]) : unmarkedFragmentContainedIn(l0, srv[start]);
        if (!fragOk) continue;
        var avail = srv.length - start;
        var upto = Math.min(avail, loc.length);
        if (upto < 2 && loc.length > 1) continue;
        var ok = true;
        for (var i = 1; i < upto; i++) {
          if (strictPair(srv[start + i], loc[i])) continue;
          var trueTail = i === upto - 1 && start + i === srv.length - 1 && i === loc.length - 1;
          if (trueTail && compatiblePair(srv[start + i], loc[i])) continue;
          ok = false; break;
        }
        if (!ok) continue;
        var out = srv.slice();
        out[start] = mergePair(out[start], loc[0]);
        for (var j = 1; j < upto; j++) out[start + j] = mergePair(out[start + j], loc[j]);
        for (var k = avail; k < loc.length; k++) {
          var lm = loc[k];
          out.push({ id: lm.id != null ? lm.id : nextId(), role: lm.role || 'text', lead: lm.lead || '', text: String(lm.text || ''), kind: lm.kind || 'text' });
        }
        return { msgs: out, orphans: [], overlap: upto, direction: 'local-clipped-newer' };
      }
      return null;
    }
    // Symmetric case: server[0] is a clipped fragment of some local[start] (e.g. relay restarted from a
    // scrolled screen while the page still holds the complete turn). Preserve older local prefix, merge
    // the overlap, and append whichever side continues.
    function serverClippedHeadAlign(srv, loc) {
      if (!loc.length || !srv.length) return null;
      var s0 = srv[0];
      for (var start = 0; start < loc.length; start++) {
        var fragOk = isClippedFragment(s0) ? fragmentContainedIn(s0, loc[start]) : unmarkedFragmentContainedIn(s0, loc[start]);
        if (!fragOk) continue;
        var avail = loc.length - start;
        var upto = Math.min(srv.length, avail);
        if (upto < 2 && srv.length > 1) continue;
        var ok = true;
        for (var i = 1; i < upto; i++) {
          if (strictPair(srv[i], loc[start + i])) continue;
          var trueTail = i === upto - 1 && i === srv.length - 1 && start + i === loc.length - 1;
          if (trueTail && compatiblePair(srv[i], loc[start + i])) continue;
          ok = false; break;
        }
        if (!ok) continue;
        var out = loc.slice(0, start);
        for (var j = 0; j < upto; j++) out.push(mergePair(srv[j], loc[start + j]));
        for (var k = upto; k < srv.length; k++) {
          var sm = srv[k];
          out.push({ id: sm.id != null ? sm.id : nextId(), role: sm.role || 'text', lead: sm.lead || '', text: String(sm.text || ''), kind: sm.kind || 'text' });
        }
        for (var m = start + upto; m < loc.length; m++) {
          var lm = loc[m];
          out.push({ id: lm.id != null ? lm.id : nextId(), role: lm.role || 'text', lead: lm.lead || '', text: String(lm.text || ''), kind: lm.kind || 'text' });
        }
        return { msgs: out, orphans: [], overlap: upto, direction: 'server-clipped-head' };
      }
      return null;
    }
    function overlapLen(a, b) {
      var max = Math.min(a.length, b.length);
      for (var k = max; k >= 1; k--) {
        if (k === 1 && textForMatch(a[a.length - 1]).length < 24) continue;
        if (seqAt(a, a.length - k, b, 0, k, true)) return k;
      }
      return 0;
    }
    // If local is already a contiguous slice of server, server is authoritative; merge the compatible
    // slice pair so a fuller local streaming body is retained and rendered local IDs are preserved.
    var clipped = clippedHeadAlign(server, local);
    if (clipped) return clipped;
    var revClipped = serverClippedHeadAlign(server, local);
    if (revClipped) return revClipped;
    if (local.length <= server.length) {
      for (var st = server.length - local.length; st >= 0; st--) {
        if (seqAt(server, st, local, 0, local.length, true)) {
          var mapped = server.slice();
          for (var mi = 0; mi < local.length; mi++) {
            mapped[st + mi] = mergePair(mapped[st + mi], local[mi]);
          }
          return { msgs: mapped, orphans: [], overlap: local.length, direction: 'server-contains-local' };
        }
      }
    }
    var kNewer = overlapLen(server, local);   // server tail matches local head: local adds newer turns
    var kOlder = overlapLen(local, server);   // local tail matches server head: local holds older turns
    if (kOlder > kNewer) {
      var olderPrefix = local.slice(0, local.length - kOlder);
      var outOlder = olderPrefix.concat(server);
      for (var oi = 0; oi < kOlder; oi++) {
        outOlder[olderPrefix.length + oi] = mergePair(outOlder[olderPrefix.length + oi], local[local.length - kOlder + oi]);
      }
      return { msgs: outOlder, orphans: [], overlap: kOlder, direction: 'local-older' };
    }
    if (kNewer > 0) {
      var newerTail = local.slice(kNewer);
      var outNew = server.slice();
      for (var ov = 0; ov < kNewer; ov++) {
        var si2 = outNew.length - kNewer + ov;
        outNew[si2] = mergePair(outNew[si2], local[ov]);
      }
      for (var ni = 0; ni < newerTail.length; ni++) {
        var nm = newerTail[ni];
        outNew.push({ id: nm.id != null ? nm.id : nextId(), role: nm.role || 'text', lead: nm.lead || '', text: String(nm.text || ''), kind: nm.kind || 'text' });
      }
      return { msgs: outNew, orphans: [], overlap: kNewer, direction: 'local-newer' };
    }
    return { msgs: server, orphans: local, overlap: 0, direction: 'disjoint' };
  }

  // Archive transcript pages (the full chat from the PC archive) are a different shape from the live
  // terminal screen: newest-first page numbers, role/text/ts messages, and optional compaction markers.
  // This turns them into the same ordered, labelled message list the Live renderer uses, including
  // compaction boundaries, so the chat surface can show full history cleanly. Legacy pages carry no
  // kind/ordinal: the Claude compaction preamble arrives as an ordinary user turn and is recognised by
  // its text. Pages from different fetch generations are never mixed.
  var COMPACTION_PREAMBLE = /^\s*This session is being continued from a previous conversation\b/i;
  var COMPACTION_MARK = /^\s*(?:context compacted|conversation compacted|conversation summarized)\b/i;
  function normalizeTranscriptRole(role) {
    var r = String(role == null ? '' : role).trim().toLowerCase();
    if (r === 'human') return 'user';
    if (r === 'ai' || r === 'model' || r === 'agent' || r === 'claude' || r === 'codex') return 'assistant';
    if (r === 'tool' || r === 'tool_use' || r === 'tool_result' || r === 'function' || r === 'function_call') return 'tool';
    if (r === 'user' || r === 'assistant' || r === 'system') return r;
    return 'other';
  }
  function transcriptMessages(pages) {
    var list = Array.isArray(pages) ? pages : [];
    var gen = '';
    for (var g = 0; g < list.length; g++) {
      var fid = list[g] && list[g].fetchId;
      if (fid) { gen = String(fid); break; }
    }
    var flat = [];
    list.forEach(function (page, pageIndex) {
      if (!page || !Array.isArray(page.messages)) return;
      // Once a generation is known, a page without that fetchId must not leak into it.
      if (gen && String(page.fetchId || '') !== gen) return;
      var number = Number.isFinite(Number(page.page)) ? Number(page.page) : (pageIndex + 1);
      page.messages.forEach(function (message, index) {
        if (!message || typeof message !== 'object') return;
        var role = normalizeTranscriptRole(message.role);
        var rawKind = String(message.kind || '').trim().toLowerCase();
        var text = String(message.text == null ? '' : message.text);
        var kind;
        if (rawKind === 'compaction' || rawKind === 'compaction_boundary' || rawKind === 'compaction-boundary') kind = 'compaction_boundary';
        else if (rawKind === 'compaction_summary' || rawKind === 'compaction-summary') kind = 'compaction_summary';
        else if (role === 'system' && (COMPACTION_MARK.test(text) || /(?:context|conversation)\s+compact|conversation\s+summarized/i.test(text))) kind = 'compaction_boundary';
        else if (role === 'user' && COMPACTION_PREAMBLE.test(text)) kind = 'compaction_summary';
        else if (role === 'user') kind = 'user';
        else if (role === 'assistant') kind = 'assistant';
        else if (role === 'tool') kind = 'tool';
        else if (role === 'system') kind = 'system';
        else kind = 'other';
        if (kind === 'compaction_boundary') {
          var label = text.trim() || 'Conversation compacted';
          if (label.length > 90) label = label.slice(0, 87) + '\u2026';
          text = label;
        }
        if (!text.trim() && kind !== 'compaction_boundary') return;
        // null/'' must not coerce to 0 (a real ts of 0 is a missing timestamp from the bridge).
        var rawOrdinal = message.ordinal;
        var ordNum = rawOrdinal === null || rawOrdinal === undefined || rawOrdinal === '' ? NaN : Number(rawOrdinal);
        var ordinal = Number.isFinite(ordNum) && ordNum >= 0 ? ordNum : null;
        var rawTs = message.ts;
        var tsNum = rawTs === null || rawTs === undefined || rawTs === '' ? NaN : Number(rawTs);
        var ts = Number.isFinite(tsNum) && tsNum > 0 ? tsNum : null;
        var id = ordinal !== null ? ('o' + ordinal) : ('p' + number + 'i' + index);
        flat.push({ id: id, page: number, seq: index,
                    ts: ts, role: role, kind: kind, text: text, ordinal: ordinal });
      });
    });
    // Page 1 is newest, so descending page order is oldest-first. Within a page, the bridge's line
    // ordinal is the most reliable order; positive ts is the fallback, then original array order.
    flat.sort(function (a, b) {
      if (a.page !== b.page) return b.page - a.page;
      if (a.ordinal !== null && b.ordinal !== null && a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
      if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
      return a.seq - b.seq;
    });
    var seen = {};
    for (var i = 0; i < flat.length; i++) {
      var base = flat[i].id, n = 1;
      while (seen[flat[i].id]) flat[i].id = base + '-' + (n++);
      seen[flat[i].id] = true;
    }
    return flat;
  }

  // THE SEGMENTER AND THE PAGE ARE ONE BUILD. The page decides how to read a leaf carousel out of these
  // rows, and this file is what reads it; a page from one build with a segmenter from another silently
  // draws the old parse as if it were current - merged chips, taps on the wrong leaf, and no error
  // anywhere. The page refuses leaf chips unless this matches its own stamp, so the two can never drift.
  var BUILD = '2027-01-02-har30-threads-messenger';

  global.MuxThreads = {
    BUILD: BUILD,
    // Can this copy parse the leaf carousel by geometry? Declared as a capability, not sniffed from the
    // function body: an old build has no parseLeafCarousel at all and must never be asked to guess.
    carousel: true,
    segment: segment,
    inspectScreen: inspectScreen,
    collapseTransient: collapseTransient,
    isTransientSpinner: isTransientSpinner,
    isGatewayFooterRow: isGatewayFooterRow,
    stripGatewayFooterLines: stripGatewayFooterLines,
    canonicalKey: canonicalKey,
    mergeHistory: mergeHistory,
    repairHistory: repairHistory,
    reconcileHistory: reconcileHistory,
    classify: classify,
    bufferKind: bufferKind,
    blockKind: blockKind,
    summarize: summarize,
    chromeStart: chromeStart,
    grouped: grouped,
    transcriptMessages: transcriptMessages,
    normalizeTranscriptRole: normalizeTranscriptRole,
    LEAD: LEAD,
  };
})(window);
