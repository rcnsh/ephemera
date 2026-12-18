---
name: mockups
description: Design options to compare, published as one ephemera mockup set with verdicts. Use when asked for mockups, design or logo options, or different ways something could look.
---

# Mockups

A mockup set is a handful of options the user compares and answers with a
letter. Each option has to be something that could ship as drawn.

It needs ephemera's MCP server (its tools `publish_mockup`, `set_verdict`,
`patch_page`, `upload_url`). Tool mechanics are in their descriptions; this
skill is how to make the options worth comparing.

## 1. Gather the real thing

Before drawing, read what the options will sit in:

- **The surface**: the screen, component or asset being changed, and the code
  that draws it. Take colours, type, spacing and radii from the project's own
  tokens.
- **The content**: what that screen really shows. Use the app's seed data or
  what a screenshot in the conversation shows; swap any real person's details
  for invented ones.
- **The limits**: which data and states the app actually has. An option that
  needs a field, an API or an asset the project doesn't have is out, or
  carries a one-line note saying what it would take.

Done when you can name the tokens file, the content source and the limits.

## 2. Draw the options

- Three to five options that differ in idea, lettered `a`, `b`, `c`… Two that
  differ by a padding value are one option.
- Show each option **inside the real screen**: the surrounding chrome, at the
  window or device size the app runs at, with the real content. A component
  floating on a blank page hides whether it fits.
- For a native app, render the option with the app's own preview or scene
  renderer when it has one, and put the screenshot in the option's page.
  Otherwise rebuild the screen in HTML from the tokens.
- Light and dark when the app has both. A logo or icon also at 16 and 32 px,
  on a light and a dark background.
- Each option's page opens with its letter, a two-or-three-word name and one
  line on what it trades away.
- Each page is self-contained: `a/index.html` with inline CSS and relative
  links to anything beside it.

## 3. Publish the set

Call `publish_mockup` with one top-level folder per option (`a/index.html`,
`b/index.html`, …), `project` = the repo name, and `name` = what the mockups
are of. Options start pending.

- **Over 2 MB or 200 files**: the set's cap holds however its files arrive,
  `upload_url` included. Shrink screenshots first (WebP or JPEG, at the size
  they're shown). Whatever is still too big (video, say) goes on its own page
  through `upload_url` without an `id` (a page takes 50 MB), and the option
  embeds or links it by that page's absolute URL.
- **The ephemera tools are missing, or ask for a sign-in**: write the same
  folders to `<tmpdir>/mockups-<name>/` with a `compare.html` that frames
  every option side by side, carry on with step 4 from those files, and tell
  the user once that ephemera needs connecting. Publish the set when it's back.

## 4. Show it

Reply with the set's URL; it shows every option side by side. If your harness
can render HTML in the conversation, render that comparison inline too. Lead
the reply with the option you would pick and the reason in one sentence, then
end the turn: the pick is the user's.

## 5. Record the answer

- A pick or a rejection: `set_verdict` on that option, with the user's reason
  in one line in `note`. Record only verdicts the user gave; the rest stay
  pending.
- A change to an option ("B but with the tint from D"): `patch_page` on the
  same set id, so verdicts stay attached. A new idea is a new folder in the
  same set.
- Then build the picked option, unless the user asked for mockups only.
