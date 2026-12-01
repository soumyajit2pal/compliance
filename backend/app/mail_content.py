"""Shared email layout and copy for Compliance by Design notifications."""
from dataclasses import dataclass
from html import escape


@dataclass(frozen=True)
class MailContent:
    title: str
    category: str
    instruction: str
    action: str
    status: str = ''


def bodies(content: MailContent, url: str, *, details=(), items=(), panel_title='Details'):
    facts = ([('Current status', content.status)] if content.status else []) + list(details)
    footer = 'This is an automated notification from Compliance by Design.'
    plain = ['Compliance by Design · ' + content.category, content.title, content.instruction]
    if facts:
        plain.append('\n'.join(f'{label}: {value}' for label, value in facts))
    if items:
        plain.append(panel_title + '\n' + '\n'.join(f'{label}: {link}' for label, link in items))
    plain.extend((f'{content.action}: {url}', footer))

    rows = ''.join(
        f'<p style="margin:0 0 8px"><strong>{escape(label)}</strong><br>{escape(value)}</p>'
        for label, value in facts
    )
    links = ''.join(
        f'<li style="margin:0 0 6px"><a style="color:#49345c" href="{escape(link, quote=True)}">{escape(label)}</a></li>'
        for label, link in items
    )
    panel = ''
    if rows or links:
        panel = (
            '<div style="margin:0 0 24px;padding:16px;background-color:#f0eaf6;'
            'border-left:3px solid #705389;font-size:14px;line-height:1.5;overflow-wrap:anywhere">'
            f'<p style="margin:0 0 12px"><strong>{escape(panel_title)}</strong></p>{rows}'
            + (f'<ul style="margin:0;padding-left:22px">{links}</ul>' if links else '') + '</div>'
        )
    html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(content.title)}</title></head>
<body style="margin:0;background-color:#f5f5f8;color:#292535;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all" aria-hidden="true">{escape(content.instruction)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f5f5f8">
<tr><td align="center" style="padding:16px 8px">
<!--[if mso]><table role="presentation" width="640" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff"
 style="max-width:640px;border:1px solid #e2dee8">
<tr><td bgcolor="#49345c" style="padding:20px 24px;color:#ffffff;text-align:left">
<strong style="font-size:19px">Compliance by Design</strong>
<div style="margin-top:4px;font-size:13px">{escape(content.category)}</div></td></tr>
<tr><td style="padding:24px;text-align:left">
<h1 style="margin:0 0 12px;font-size:24px;line-height:1.25;color:#49345c">{escape(content.title)}</h1>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">{escape(content.instruction)}</p>
{panel}
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td bgcolor="#705389" style="border-radius:6px">
<a href="{escape(url, quote=True)}" style="display:inline-block;border:12px solid #705389;
color:#ffffff;text-decoration:none;font-size:15px;font-weight:bold">{escape(content.action)}</a>
</td></tr></table>
</td></tr>
<tr><td bgcolor="#f8f7fa" style="padding:14px 24px;color:#696173;text-align:left;font-size:12px;line-height:1.5">{footer}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>"""
    return '\n\n'.join(plain), html
