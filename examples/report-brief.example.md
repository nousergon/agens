# Report rules

You get these rules when you call the `report` tool without arguments. Call
it that way before you write, each time. The same answer has `max_words`,
the limit for the body.

## Write the report

- `title`: one line of at most 120 characters that says what the report is
  about.
- `body`: Markdown. Don't repeat the title. The tool adds the title, your
  name and the date.

1. Open with the outcome: what you found, or what you recommend.
2. Then give the evidence. Link or name the record behind each claim, and
   give its date in the time zone that the record uses.
3. End with what remains unknown, and what would settle it. If you couldn't
   check something, say so. Leave out a claim that has no evidence.

Stay within `max_words`. If the report must be longer, make the first line
of the body the reason, in this form, and open with the outcome below it:

```text
Longer because: each of the nine services needs its own table.
```

## Keep out what is confidential

Others can read the report. Leave out keys, tokens, account numbers and
personal details, also when they stand in a source. Say that you left
something out if the reader needs to know.

## Save it and reply

Call `report` with `title` and `body`. The report is saved only when the
answer has a `link`.

An `error` can also come after the save, while the tool waits for the page.
So look at what it says:

- `report_invalid`, `report_too_long` or `wiki_secret_found`: nothing was
  saved. Repair the title, the length or the text and call again. If you
  can't, say that the report wasn't saved.
- Anything else: don't call again, because that could save the report
  twice. Say that you don't know whether the report was saved, and give the
  `error` as the tool returned it.

Then reply with two or three sentences that give the outcome, and the
`link` as the tool returned it. Follow the `note` beside it:

- It says that the report is published: give the link.
- It says that the link opens within the hour: say that beside the link.
