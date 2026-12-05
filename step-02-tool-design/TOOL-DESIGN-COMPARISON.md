# Good vs Bad MCP Tool Design

## Bad design
- Vague name: do_thing
- Empty description gives the model no guidance
- Loose input schema accepts unclear data

## Good design
- Specific names: list_notes, get_note, create_note, delete_note
- Descriptions explain when each tool should be used
- Precise Zod schemas define required fields and limits
- Structured output and annotations clarify results and tool behavior

## Conclusion
Clear names, descriptions and input schemas help models select the correct tool reliably.
