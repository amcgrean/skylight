// The connector's sign-in page, in Family Hub's mid-century look (cream, pink, mint).

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STYLE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
         background: #FBF3E4; color: #2E2A26; font: 17px/1.45 -apple-system, "Josefin Sans", "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 420px; background: #FFFDF8; border: 1px solid #EADFCB; border-radius: 22px;
         padding: 28px 24px; box-shadow: 0 6px 24px rgba(46, 42, 38, .06); }
  h1 { margin: 0 0 4px; font-size: 26px; color: #B83E61; letter-spacing: .3px; }
  p { margin: 8px 0; color: #4A433C; }
  .what { background: #D5EEE2; color: #2F5248; border-radius: 14px; padding: 12px 14px; margin: 16px 0; font-size: 15px; }
  label { display: block; margin: 18px 0 6px; font-weight: 600; }
  input[type=text] { width: 100%; font: 600 26px/1 ui-monospace, Menlo, monospace; letter-spacing: 4px; text-align: center;
         text-transform: uppercase; padding: 14px; border: 2px solid #C9BBA3; border-radius: 14px; background: #fff; color: #2E2A26; }
  input[type=text]:focus { outline: none; border-color: #2F6B5A; }
  .hint { font-size: 14px; color: #6B6157; }
  .error { background: #F8D7DE; color: #5E3A45; border-radius: 12px; padding: 10px 12px; font-size: 15px; }
  .buttons { display: flex; gap: 10px; margin-top: 20px; }
  button { flex: 1; font: 600 17px/1 inherit; padding: 14px; border-radius: 999px; border: 0; cursor: pointer; }
  .go { background: #2F6B5A; color: #fff; }
  .no { background: #F1E8D8; color: #4A433C; flex: .6; }
`;

function shell(content) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Claude to Family Hub</title><style>${STYLE}</style></head>
<body><main>${content}</main></body></html>`;
}

export function authorizePage({ params, clientName, error, fatal }) {
  if (fatal) return shell(`<h1>Family Hub</h1><p class="error">${esc(fatal)}</p>`);
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return shell(`
  <h1>Family Hub</h1>
  <p><strong>${esc(clientName || 'Claude')}</strong> wants to connect to your household's inventory.</p>
  <div class="what">It will be able to read and update the pantry, fridge and freezer: items, counts, dates, shelf photos from scans and the shopping list.</div>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="/authorize">
    ${hidden}
    <label for="link_code">Link code</label>
    <input id="link_code" name="link_code" type="text" inputmode="text" autocomplete="one-time-code"
           autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" autofocus>
    <p class="hint">Make one in Family Hub. It works once, for 15 minutes.</p>
    <div class="buttons">
      <button class="no" type="submit" name="action" value="deny" formnovalidate>Cancel</button>
      <button class="go" type="submit" name="action" value="allow">Connect</button>
    </div>
  </form>`);
}

export function homePage(origin) {
  return shell(`<h1>Family Hub</h1>
  <p>This is the Claude connector for the household inventory.</p>
  <div class="what">In Claude, add a custom connector with this URL:<br><strong>${esc(origin)}/mcp</strong></div>`);
}
