# UI Design Policy

Align visual hierarchy, copy, decoration, and state presentation with the information users need to make decisions and act.

## Principles

| Principle | Criterion |
|-----------|-----------|
| Meaningful emphasis | Use color, icons, and decoration to carry meaning such as status, attention, primary action, or selection |
| Information needed for decisions | Show a screen or region name once in its heading. Do not implement a small label or subtitle that repeats it in different words or another language, or add explanations and promotional copy that do not help the next decision or action |
| Consistent scales | Choose text, spacing, and surfaces from existing tokens or a small, consistent scale |
| Decoration expresses hierarchy | Use gradients, shadows, cards, and modals for intentional hierarchy or brand expression rather than decoration alone |
| Honest states | Do not show numbers, updates, activity, or success absent from actual data |
| Consistent interaction | Use the same components and interaction model for the same kinds of settings and actions |
| Explicit specifications prevail | Preserve the task's purpose and copy, brand expression, design references, and the existing design system |

## Applicability

Apply these criteria to visual decisions about UI color, typography, copy, decoration, states, and interactions. Give priority to the task's specified purpose, copy, and brand expression, explicit design systems and tokens, and design references. Use this policy to guide visual decisions in areas they leave unspecified, including loading, empty, and failure states omitted from a reference. When completing an existing provisional implementation, preserve its information and functionality while including visuals and copy that violate these criteria in the changes.

## Color and emphasis

When every item shares the same normal state, show each state name or normal value required by the task as ordinary text. Preserve the required state information while returning only its emphasis to the ordinary row style; do not emphasize the uniform normal state with color, badges, or colored strips.

| Criterion | Verdict |
|----------|---------|
| Color or badges distinguish exceptions from normal states, including errors, unverified states, overdue items, and failures, as well as primary actions or selection | OK |
| When every item shares the same normal state, each state name or normal value required by the task appears as ordinary text | OK |
| Color, badges, or colored strips emphasize a normal state shared by every item, erasing contrast with exceptions | REJECT |
| Colored strips or thick `border-left` values repeat on ordinary list rows and create emphasis unrelated to row state | REJECT |
| Specified brand colors, status colors, or design tokens are used for their corresponding purpose | OK |
| Emoji or special characters are added to headings or labels as decoration unrelated to content | REJECT |
| Emoji or icons convey an action or state and also provide a name or alternative representation | OK |

## Information and action names

Default to adding nothing when the heading alone makes the location clear. Do not automatically add small labels, subtitles, or auxiliary elements before or after headings. Place state descriptions, action guidance, errors or supplementary information, and notes for complex inputs or safety next to the corresponding state, action, or input rather than around the heading.

| Criterion | Verdict |
|----------|---------|
| A small label (an eyebrow) or subtitle immediately before or after a screen or region heading repeats its name or content in different words or another language | REJECT |
| A heading, subtitle, or explanation merely restates the same feature or state without adding information for the next decision | REJECT |
| A tagline, value proposition, or promotional expression intended by the task or brand serves as primary content | OK |
| An action named only `Submit`, `Run`, or `Send` leaves what will be confirmed or changed unclear | REJECT |
| An action name describes its target and result specifically | OK |
| A short explanation describes a state, provides guidance, an error, or supplementary information needed for an action, or supports a complex input decision or legal or safety note | OK |

For example, adding "SEAMLESS WORKFLOW" above "Notification settings" on a settings screen is redundant decoration. A value-proposition tagline requested for a consumer service landing page is primary content and falls on the other side of this distinction.

## Typography and surfaces

| Criterion | Verdict |
|----------|---------|
| Font size, weight, and line height come from the existing scale or tokens such as CSS variables | OK |
| Slightly different direct values proliferate across adjacent elements and obscure the hierarchy of headings, body text, and supporting information | REJECT |
| Gradients, glow, or broad colored blur shadows are added for decoration alone | REJECT |
| Cards or modals wrap the same content in nested layers that add only boundaries | REJECT |
| A gradient, shadow, or surface serves an intentional brand expression, clear hierarchy, or legibility | OK |
| Changes between loading, hover, and focus unnecessarily disrupt the current screen or target context or the positions of interactive targets | REJECT |
| A short loading period uses an inline status, spinner, or text while preserving the screen heading and positions of interactive targets | OK |
| The primary action's target area, secondary actions, focus, and hover preserve the same target and dimensions | OK |

## States and numbers

| Criterion | Verdict |
|----------|---------|
| `Live`, a green pulse, or an active indicator appears without actual updates or a connection | REJECT |
| Estimated or invented utilization, counts, ratings, or other numbers are shown for appearance | REJECT |
| Values derive from actual data or a defined calculation without inventing missing values. Tables and details use blank, not fetched, or not applicable expressions that preserve the position and reality of missing data | OK |
| An indicator represents an actual state and asynchronous updates | OK |

## Consistent interactions and regions

| Criterion | Verdict |
|----------|---------|
| Toggles, checkboxes, and custom controls are mixed inconsistently for the same kind of setting | REJECT |
| A row-wide detail action is separated from secondary row actions without nested interactive elements | OK |
| A row with secondary actions leaves whether detail or the secondary action will run unclear | REJECT |
| A scroll region or fixed element overlaps actions or body content | REJECT |

## Example

```tsx
// REJECT - Ambiguous action and decoration that explain no feature
<section className="gradient-card">
  <p>✨ OPERATIONS ✨</p>
  <button>Submit</button>
</section>

// OK - Preserve the existing status color and name the action's result
<button className="primary-action">Save changes</button>
<span className="error-status">Save failed</span>
```
