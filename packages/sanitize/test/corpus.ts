// SPDX-License-Identifier: AGPL-3.0-only

// Synthetic HTML email corpus. Written by hand to mimic the structures real senders produce
// (newsletter builders, transactional templates, Outlook/Word, Gmail and Apple Mail replies).
// No real messages or downloaded content.

export interface CorpusEmail {
  id: string;
  kind:
    | 'newsletter'
    | 'transactional'
    | 'outlook'
    | 'gmail-reply'
    | 'apple-mail'
    | 'plain'
    | 'tracking';
  html: string;
}

const remote = (path: string) => `https://cdn.example-sender.test/${path}`;
const pixel = (id: string) =>
  `<img src="https://t.example-tracker.test/open/${id}.gif" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />`;

function newsletter(
  i: number,
  opts: { dark?: boolean; vmlButton?: boolean; fonts?: boolean; columns?: number },
): string {
  const cols = opts.columns ?? 2;
  const colWidth = Math.floor(560 / cols);
  const card = (n: number) => `
            <td class="stack" width="${colWidth}" valign="top" style="padding:0 10px 20px 10px;width:${colWidth}px">
              <img src="${remote(`n${i}/card${n}.jpg`)}" width="${colWidth - 20}" alt="Story ${n}" style="display:block;width:100%;max-width:${colWidth - 20}px;height:auto;border-radius:6px" />
              <h3 style="margin:12px 0 6px 0;font:600 17px/22px Georgia,'Times New Roman',serif;color:#111">Story headline ${n}</h3>
              <p style="margin:0;font:14px/21px Helvetica,Arial,sans-serif;color:#555">A short teaser paragraph for story ${n} with a <a href="https://news.example-sender.test/s/${n}?utm_source=newsletter&amp;utm_medium=email" style="color:#0a66c2;text-decoration:underline">read more</a> link.</p>
            </td>`;
  const button = opts.vmlButton
    ? `<div><!--[if mso]>
  <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="https://news.example-sender.test/cta" style="height:44px;v-text-anchor:middle;width:220px;" arcsize="10%" strokecolor="#0a66c2" fillcolor="#0a66c2">
    <w:anchorlock/>
    <center style="color:#ffffff;font-family:sans-serif;font-size:16px;font-weight:bold;">Read the issue</center>
  </v:roundrect>
<![endif]--><a href="https://news.example-sender.test/cta" style="background-color:#0a66c2;border-radius:4px;color:#ffffff;display:inline-block;font-family:sans-serif;font-size:16px;font-weight:bold;line-height:44px;text-align:center;text-decoration:none;width:220px;-webkit-text-size-adjust:none;mso-hide:all;">Read the issue</a></div>`
    : `<a href="https://news.example-sender.test/cta" class="btn" style="display:inline-block;padding:12px 24px;background:#0a66c2;color:#fff;border-radius:4px;text-decoration:none;font:600 15px Helvetica,Arial,sans-serif">Read the issue</a>`;
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="x-apple-disable-message-reformatting" />
${opts.dark ? '<meta name="color-scheme" content="light dark" /><meta name="supported-color-schemes" content="light dark" />' : ''}
<title>Weekly digest #${i}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
${opts.fonts ? `<link href="https://fonts.example-fonts.test/css2?family=Inter:wght@400;600" rel="stylesheet" type="text/css" />` : ''}
<style type="text/css">
  ${opts.fonts ? `@import url('https://fonts.example-fonts.test/css2?family=Inter');` : ''}
  body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
  .preheader { display: none !important; visibility: hidden; opacity: 0; color: transparent; height: 0; width: 0; }
  .hero { background-image: url('${remote(`n${i}/hero-bg.jpg`)}'); background-size: cover; }
  @media screen and (max-width: 600px) {
    .container { width: 100% !important; }
    .stack { display: block !important; width: 100% !important; }
    .btn { width: 100% !important; }
  }
  ${opts.dark ? `@media (prefers-color-scheme: dark) { .dm-bg { background-color: #111111 !important; } .dm-text { color: #eeeeee !important; } }` : ''}
</style>
</head>
<body style="margin:0;padding:0;background-color:#f2f4f6" class="dm-bg">
<span class="preheader">This week's top stories, plus an exclusive offer inside.</span>
<center>
<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" bgcolor="#f2f4f6">
  <tr>
    <td align="center" valign="top" style="padding:24px 0">
      <!--[if (gte mso 9)|(IE)]><table align="center" border="0" cellspacing="0" cellpadding="0" width="600"><tr><td align="center" valign="top" width="600"><![endif]-->
      <table role="presentation" class="container" border="0" cellpadding="0" cellspacing="0" width="600" style="width:600px;max-width:600px;background:#ffffff;border-radius:8px">
        <tr>
          <td class="hero" background="${remote(`n${i}/hero-bg.jpg`)}" bgcolor="#0a2540" valign="top" style="padding:40px 30px;text-align:center">
            <!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:600px;height:220px;"><v:fill type="tile" src="${remote(`n${i}/hero-bg.jpg`)}" color="#0a2540" /><v:textbox inset="0,0,0,0"><![endif]-->
            <img src="${remote(`n${i}/logo.png`)}" srcset="${remote(`n${i}/logo.png`)} 1x, ${remote(`n${i}/logo@2x.png`)} 2x" width="140" height="40" alt="Sender logo" style="display:block;margin:0 auto 16px auto" />
            <h1 class="dm-text" style="margin:0;font:700 28px/34px Helvetica,Arial,sans-serif;color:#ffffff">The Weekly Digest</h1>
            <!--[if gte mso 9]></v:textbox></v:rect><![endif]-->
          </td>
        </tr>
        <tr>
          <td style="padding:24px 20px 0 20px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${Array.from({ length: cols }, (_, k) => card(k + 1)).join('')}
            </tr></table>
          </td>
        </tr>
        <tr><td align="center" style="padding:10px 30px 30px 30px">${button}</td></tr>
        <tr>
          <td style="padding:20px 30px;background:#fafafa;border-top:1px solid #eeeeee;font:12px/18px Helvetica,Arial,sans-serif;color:#888888;text-align:center">
            You are receiving this because you subscribed. <a href="https://news.example-sender.test/unsubscribe?u=abc${i}" style="color:#888888">Unsubscribe</a> &middot; <a href="https://news.example-sender.test/prefs" style="color:#888888">Preferences</a><br />
            Example Media Inc., 1 Market St, Springfield
          </td>
        </tr>
      </table>
      <!--[if (gte mso 9)|(IE)]></td></tr></table><![endif]-->
    </td>
  </tr>
</table>
</center>
${pixel(`nl${i}`)}
</body>
</html>`;
}

function receipt(i: number, opts: { items: number; logoCid?: boolean }): string {
  const rows = Array.from(
    { length: opts.items },
    (_, k) => `<tr>
      <td style="padding:8px 0;border-bottom:1px solid #eee">Item ${k + 1} &ndash; Widget size ${k + 3}</td>
      <td align="center" style="padding:8px 0;border-bottom:1px solid #eee">${k + 1}</td>
      <td align="right" style="padding:8px 0;border-bottom:1px solid #eee;font-variant-numeric:tabular-nums">$${(9.99 * (k + 1)).toFixed(2)}</td>
    </tr>`,
  ).join('');
  return `<html><head><meta charset="utf-8"><style>
    .receipt td, .receipt th { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; }
    .total { font-weight: 700; font-size: 16px !important; }
    a.track { color: #2b6cb0; }
  </style></head>
<body bgcolor="#ffffff" text="#222222" link="#2b6cb0">
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table class="receipt" width="560" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
  <tr><td colspan="3" style="padding:20px 0">
    <img src="${opts.logoCid ? `cid:logo-${i}@shop.example.test` : remote(`shop/logo-${i}.png`)}" alt="Shop" width="120" height="32">
  </td></tr>
  <tr><td colspan="3"><h2 style="margin:0 0 4px 0">Thanks for your order!</h2><p style="margin:0 0 16px 0;color:#666">Order <b>#${100200 + i}</b> &middot; placed 2 November 2026</p></td></tr>
  <tr>
    <th align="left" style="border-bottom:2px solid #222;padding:6px 0">Item</th>
    <th style="border-bottom:2px solid #222;padding:6px 0">Qty</th>
    <th align="right" style="border-bottom:2px solid #222;padding:6px 0">Price</th>
  </tr>
  ${rows}
  <tr><td colspan="2" class="total" style="padding:12px 0">Total</td><td align="right" class="total" style="padding:12px 0">$${(9.99 * ((opts.items * (opts.items + 1)) / 2)).toFixed(2)}</td></tr>
  <tr><td colspan="3" style="padding:16px 0">
    <a class="track" href="https://shop.example.test/orders/${100200 + i}/track?ref=email" target="_blank">Track your package</a> &nbsp;|&nbsp;
    <a href="mailto:support@shop.example.test?subject=Order%20${100200 + i}">Contact support</a> &nbsp;|&nbsp;
    <a href="tel:+15555550100">+1 555 555 0100</a>
  </td></tr>
  <tr><td colspan="3" style="font-size:11px;color:#999;padding-top:24px">Shop Example LLC &middot; This is a transactional message about your purchase.</td></tr>
</table>
</td></tr></table>
${pixel(`rc${i}`)}
</body></html>`;
}

function outlook(i: number, opts: { withImage?: boolean; withSignatureTable?: boolean }): string {
  return `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns:m="http://schemas.microsoft.com/office/2004/12/omml" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=us-ascii">
<meta name="Generator" content="Microsoft Word 15 (filtered medium)">
<!--[if !mso]><style>v\\:* {behavior:url(#default#VML);}
o\\:* {behavior:url(#default#VML);}
w\\:* {behavior:url(#default#VML);}
.shape {behavior:url(#default#VML);}
</style><![endif]--><style><!--
/* Font Definitions */
@font-face
	{font-family:"Cambria Math";
	panose-1:2 4 5 3 5 4 6 3 2 4;}
@font-face
	{font-family:Aptos;}
/* Style Definitions */
p.MsoNormal, li.MsoNormal, div.MsoNormal
	{margin:0in;
	font-size:12.0pt;
	font-family:"Aptos",sans-serif;
	mso-ligatures:standardcontextual;}
a:link, span.MsoHyperlink
	{mso-style-priority:99;
	color:#467886;
	text-decoration:underline;}
span.EmailStyle17
	{mso-style-type:personal-compose;
	font-family:"Aptos",sans-serif;
	color:windowtext;}
.MsoChpDefault
	{mso-style-type:export-only;
	font-size:10.0pt;}
@page WordSection1
	{size:8.5in 11.0in;
	margin:1.0in 1.0in 1.0in 1.0in;}
div.WordSection1
	{page:WordSection1;}
--></style><!--[if gte mso 9]><xml>
<o:shapedefaults v:ext="edit" spidmax="1026" />
</xml><![endif]--><!--[if gte mso 9]><xml>
<o:shapelayout v:ext="edit">
<o:idmap v:ext="edit" data="1" />
</o:shapelayout></xml><![endif]-->
</head>
<body lang="EN-US" link="#467886" vlink="#96607D" style="word-wrap:break-word">
<div class="WordSection1">
<p class="MsoNormal">Hi team,<o:p></o:p></p>
<p class="MsoNormal"><o:p>&nbsp;</o:p></p>
<p class="MsoNormal">Please find the Q${(i % 4) + 1} numbers below. Let me know if anything looks off before <b>Thursday</b>.<o:p></o:p></p>
<p class="MsoNormal"><o:p>&nbsp;</o:p></p>
<table class="MsoTableGrid" border="1" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border:none;mso-border-alt:solid windowtext .5pt;mso-yfti-tbllook:1184;mso-padding-alt:0in 5.4pt 0in 5.4pt">
<tr style="mso-yfti-irow:0;mso-yfti-firstrow:yes">
<td width="208" valign="top" style="width:155.8pt;border:solid windowtext 1.0pt;padding:0in 5.4pt 0in 5.4pt"><p class="MsoNormal"><b>Region<o:p></o:p></b></p></td>
<td width="208" valign="top" style="width:155.8pt;border:solid windowtext 1.0pt;border-left:none;padding:0in 5.4pt 0in 5.4pt"><p class="MsoNormal"><b>Revenue<o:p></o:p></b></p></td>
</tr>
<tr><td width="208" valign="top" style="width:155.8pt;border:solid windowtext 1.0pt;border-top:none;padding:0in 5.4pt 0in 5.4pt"><p class="MsoNormal">North<o:p></o:p></p></td>
<td width="208" valign="top" style="width:155.8pt;border-top:none;border-left:none;border-bottom:solid windowtext 1.0pt;border-right:solid windowtext 1.0pt;padding:0in 5.4pt 0in 5.4pt"><p class="MsoNormal">$${120 + i}k<o:p></o:p></p></td></tr>
</table>
<p class="MsoNormal"><o:p>&nbsp;</o:p></p>
${
  opts.withImage
    ? `<p class="MsoNormal"><!--[if gte vml 1]><v:shape id="Picture_x0020_1" o:spid="_x0000_i1025" type="#_x0000_t75" style="width:300pt;height:150pt;visibility:visible"><v:imagedata src="cid:image001.png@01DB2A3C.5E6F7A80" o:title="" /></v:shape><![endif]--><![if !vml]><img width="400" height="200" style="width:4.1666in;height:2.0833in" src="cid:image001.png@01DB2A3C.5E6F7A80" v:shapes="Picture_x0020_1"><![endif]><o:p></o:p></p>`
    : ''
}
<p class="MsoNormal">Thanks,<o:p></o:p></p>
${
  opts.withSignatureTable
    ? `<table class="MsoNormalTable" border="0" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
<tr><td style="padding:0in 0in 0in 0in"><p class="MsoNormal"><b><span style="font-size:10.0pt;color:#1F3864">Jordan Example<o:p></o:p></span></b></p>
<p class="MsoNormal"><span style="font-size:9.0pt;color:gray">Finance Lead | Example Corp<o:p></o:p></span></p>
<p class="MsoNormal"><span style="font-size:9.0pt"><a href="https://corp.example.test/"><span style="color:#467886">corp.example.test</span></a><o:p></o:p></span></p></td>
<td style="padding:0in 0in 0in 8pt"><p class="MsoNormal"><img width="64" height="64" style="width:.6666in;height:.6666in" id="Picture_x0020_2" src="cid:image002.jpg@01DB2A3C.5E6F7A80" alt="Logo"></p></td></tr>
</table>`
    : '<p class="MsoNormal">Jordan<o:p></o:p></p>'
}
</div>
</body>
</html>`;
}

function gmailReply(i: number, depth: number): string {
  let quoted = `<div dir="ltr">Original question ${i}: can we move the review to next week?<br><br>Thanks,<br>Sam</div>`;
  for (let d = 0; d < depth; d++) {
    quoted = `<div dir="ltr">Reply level ${d + 1}: ${d % 2 ? 'Sounds good to me.' : 'Works for me, <a href="https://cal.example.test/e/123">calendar link</a>.'}</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Nov 2, 2026 at ${9 + d}:15 AM Person ${d} &lt;<a href="mailto:person${d}@example.test">person${d}@example.test</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${quoted}</blockquote></div>`;
  }
  return `<div dir="ltr"><div>Forwarding this thread, see below.</div><div><br></div><div class="gmail_signature" data-smartmail="gmail_signature"><div dir="ltr"><span style="color:rgb(102,102,102)">Alex | Example Co</span></div></div></div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>From: <strong class="gmail_sendername" dir="auto">Sam</strong> <span dir="auto">&lt;<a href="mailto:sam@example.test">sam@example.test</a>&gt;</span><br>Date: Mon, Nov 2, 2026 at 8:00 AM<br>Subject: Review timing<br>To: &lt;<a href="mailto:alex@example.test">alex@example.test</a>&gt;<br></div><br><br>${quoted}</div>`;
}

function appleMail(i: number, images: number): string {
  const imgs = Array.from(
    { length: images },
    (_, k) =>
      `<div><img apple-inline="yes" id="${k}A1B2C3D4-E5F6" src="cid:${k}F7B1A2C3-4D5E-6F70-8192-A3B4C5D6E7F${i}@home" alt="IMG_${4000 + k}.jpeg" width="320" height="240" style="max-width:100%"></div>`,
  ).join('<br>');
  return `<html><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head><body style="overflow-wrap: break-word; -webkit-nbsp-mode: space; line-break: after-white-space;"><div dir="ltr">Photos from the weekend 📷</div>${imgs}<div dir="ltr"><br><blockquote type="cite">On 1 Nov 2026, at 18:02, Robin &lt;robin@example.test&gt; wrote:<br><br></blockquote></div><blockquote type="cite"><div dir="ltr">Send me the pictures when you can!</div></blockquote><div><br></div><div>Sent from my iPhone</div></body></html>`;
}

function plain(i: number): string {
  return `<div style="font-family:monospace">Build #${i} failed on <b>main</b>.</div>
<pre style="background:#f6f8fa;padding:8px;border-radius:4px;white-space:pre-wrap">error TS2322: Type 'string' is not assignable to type 'number'.
  at src/index.ts:12:5 &lt;module&gt;</pre>
<p>View the run: <a href="https://ci.example.test/runs/${i}">https://ci.example.test/runs/${i}</a></p>
<ul><li>Commit <code>a1b2c3d</code></li><li>Author: dev@example.test</li></ol>
<p>Unclosed <i>tags and <b>mis-nested</i> markup</b> are common.</p>`;
}

function tracking(i: number): string {
  return `<html><body>
<table width="100%" style="background:url(https://t.example-tracker.test/bg/${i}.png) no-repeat"><tr><td>
<p>Hi there, we noticed you left something in your cart.</p>
<picture><source srcset="${remote(`cart/${i}.webp`)}" type="image/webp"><img src="${remote(`cart/${i}.jpg`)}" alt="Cart item" width="300"></picture>
<p><a href="https://click.example-tracker.test/c/${i}?u=https%3A%2F%2Fshop.example.test%2Fcart" ping="https://t.example-tracker.test/ping/${i}">Return to cart</a></p>
<div style="background-image:url('https://t.example-tracker.test/css-open/${i}.png');height:1px"></div>
<img src="//t.example-tracker.test/proto-relative/${i}.gif" width="1" height="1">
<img src="http://insecure.example-tracker.test/${i}.gif" width="1" height="1">
<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" alt="dot">
<video src="${remote(`v/${i}.mp4`)}" poster="${remote(`v/${i}.jpg`)}" controls></video>
<audio src="${remote(`a/${i}.mp3`)}"></audio>
</td></tr></table>
<img src="https://t.example-tracker.test/open/${i}.gif?e=user%40example.test" width="0" height="0" style="display:none">
</body></html>`;
}

export function buildCorpus(): CorpusEmail[] {
  const out: CorpusEmail[] = [];
  const add = (kind: CorpusEmail['kind'], html: string) =>
    out.push({ id: `${kind}-${out.filter((e) => e.kind === kind).length + 1}`, kind, html });
  add('newsletter', newsletter(1, { columns: 2 }));
  add('newsletter', newsletter(2, { columns: 3, vmlButton: true }));
  add('newsletter', newsletter(3, { columns: 1, dark: true, fonts: true }));
  add('newsletter', newsletter(4, { columns: 2, vmlButton: true, dark: true }));
  add('newsletter', newsletter(5, { columns: 3, fonts: true }));
  add('newsletter', newsletter(6, { columns: 2, dark: true }));
  add('newsletter', newsletter(7, { columns: 4, vmlButton: true, fonts: true }));
  add('newsletter', newsletter(8, { columns: 6, vmlButton: true, dark: true, fonts: true }));
  add('transactional', receipt(1, { items: 2 }));
  add('transactional', receipt(2, { items: 5, logoCid: true }));
  add('transactional', receipt(3, { items: 12 }));
  add('transactional', receipt(4, { items: 1, logoCid: true }));
  add('transactional', receipt(5, { items: 30 }));
  add('transactional', receipt(6, { items: 3 }));
  add('outlook', outlook(1, {}));
  add('outlook', outlook(2, { withImage: true }));
  add('outlook', outlook(3, { withSignatureTable: true }));
  add('outlook', outlook(4, { withImage: true, withSignatureTable: true }));
  add('outlook', outlook(5, { withSignatureTable: true }));
  add('gmail-reply', gmailReply(1, 1));
  add('gmail-reply', gmailReply(2, 3));
  add('gmail-reply', gmailReply(3, 6));
  add('gmail-reply', gmailReply(4, 12));
  add('apple-mail', appleMail(1, 1));
  add('apple-mail', appleMail(2, 3));
  add('apple-mail', appleMail(3, 6));
  add('plain', plain(1));
  add('plain', plain(2));
  add('tracking', tracking(1));
  add('tracking', tracking(2));
  return out;
}
