# UI Design Knowledge

## Allocating color and attention

Color, contrast, and icons carry information through channels parallel to shape and text. Applying the same emphasis to many ordinary items disperses attention and weakens the signal from exceptions and primary actions. When every item shares the same normal state, show each required state name or normal value as ordinary text without emphasizing it with color, badges, or colored strips. Replace the emphasis with ordinary text rather than removing required normal-state information.

| Condition | Meaning and options |
|-----------|---------------------|
| An exception that differs from the normal state, such as an error, unverified state, overdue item, or failure, a selection, or a primary action must be distinguished from nearby ordinary items | Limited color, contrast, and font weight can carry the difference |
| Every item shares the same normal state | Keep each required state name or normal value as ordinary text without color, badge, or colored-strip emphasis |
| Every item has the same colored badge or strip | Emphasis becomes ordinary background and text alone carries the state difference |
| State is represented by color alone | The difference disappears with color vision or display conditions, so a state name or shape also carries the information |
| A brand or design system defines colors | Existing tokens connect meanings to purposes and provide a foundation for consistency |

Emoji and special characters have cultural meanings and platform-dependent rendering. They can provide a visual shortcut when directly representing an action or content, but as ornaments on feature names they only add more material to read.

## Typography and spatial hierarchy

Differences in font size, weight, line height, and spacing express relationships among headings, body text, and supporting information. Slightly different values introduced location by location make intentional hierarchy indistinguishable from incidental implementation differences.

| Condition | Meaning and options |
|-----------|---------------------|
| Text with the same role appears across screens or regions | Shared scale tokens connect the role to its values |
| Long-form text and short action labels coexist | Line height, weight, and width affect readability alongside size |
| A new heading is added to an existing screen | The existing scale preserves consistency when the heading has an existing role |
| A list contains dense information | Line height and spacing affect scanning, while repeated row structure matters more than a large heading |

Tokens work by connecting the same role to the same scale, not by hiding values. A small scale also lets design changes be managed by role instead of isolated values.

## The role of surfaces and decoration

Borders, backgrounds, shadows, and gradients can indicate grouping and foreground or background relationships. Wrapping the same group in several surfaces obscures which boundary carries meaning.

| Condition | Meaning and options |
|-----------|---------------------|
| Distinct interaction regions such as a list and its details need separation | Surfaces, whitespace, and headings can express the region boundary |
| Cards are nested inside equivalent cards | Nested boundaries add no content hierarchy and reduce usable width |
| A subtle shadow or gradient is present | Its contribution to surface separation or brand expression is related to the amount of visual change |
| A broad blur shadow or glow is present | It attracts more attention than its surroundings and can displace the primary action as the focal point |

More decoration does not imply more polish. Whitespace, alignment, and repeated intervals can communicate structure without adding surfaces.

## Copy and action recognition

Users predict their current location and an action's result from headings and action names. Show a screen or region name in its heading alone, and default to adding nothing when the heading makes the location clear. Do not automatically add small labels, subtitles, or auxiliary elements before or after it; place necessary explanations next to the corresponding state, action, or input.

| Condition | Meaning and options |
|-----------|---------------------|
| A small label, subtitle, or auxiliary element is proposed before or after a heading | Leave it out when the heading alone identifies the location. If a state, action, or input needs explanation, place it next to the corresponding element rather than around the heading. Translating or rephrasing the name adds no new information |
| A primary action modifies or confirms existing data | A verb combined with its target makes the result easier to predict |
| An action is named only `Submit` or `Run` | The form mechanism is clear but the domain outcome is not |
| A promotional subtitle accompanies a feature name | Promotional language mixes with the feature identifier and weakens terminology consistency across screens |
| The task or brand calls for a value-proposition tagline | The tagline serves as primary content on an introductory screen rather than duplicating a feature name |
| An action is destructive or permissions are complex | A short explanation of results or impact provides information for the decision |

## Sources of states and numbers

A screen's state presentation helps users estimate the system's current condition. Live indicators or numbers without an actual subscription or calculation imply updates or health that do not exist.

| Condition | Meaning and options |
|-----------|---------------------|
| A value comes from actual data or a defined derived calculation | Presentation and action results can update from the same source |
| A value has no source | Blank, not fetched, or not applicable preserves the position and reality of missing data, unlike a guessed value that appears available |
| Asynchronous updates or a connection are implemented | The measured state can support a live indicator |
| A list or details appear after loading | A skeleton occupying the same region is one option for reducing movement during the transition |
| Loading is brief | An inline status, spinner, or text can communicate the state while preserving the current screen and positions of interactive targets |

The form of a loading indicator matters less than preserving the current screen or target context and interactive positions. Invented rows or values shown as real data blur the distinction between an unfinished state and measured values.

## Interaction targets and dimensions

A list row's primary action and secondary actions represent different intents for the same item. Overlapping regions or nested interactive elements obscure the target for both event propagation and assistive technology.

| Condition | Meaning and options |
|-----------|---------------------|
| Row details coexist with edit or delete actions within the row | Independent sibling controls and clear regions distinguish the targets |
| Several settings of the same kind appear | Components with the same interaction model reuse learned recognition of current values and change behavior |
| Border or dimensions are added on hover or focus | Surrounding content moves, displacing pointer and reading positions |
| A fixed footer or horizontal scrolling is present | Viewport and spacing determine whether the final content and actions remain visible |
