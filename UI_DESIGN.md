# Pulse Clinic UI Design

## Direction

The interface matches the repository's dark forest-green palette: charcoal-green surfaces, lime primary actions, mint success states, and clear text hierarchy. The refreshed patient and staff layouts retain flat surfaces without the original decorative gradients or glows. The waiting-room display stays dark with oversized lime token numbers. The UI refresh changes presentation only, not queue behavior or backend architecture.

## Color system

| Role | Color |
| --- | --- |
| Dashboard background | `#101715` |
| Card surface | `#171F1C` |
| Raised surface | `#1C2622` |
| Field surface | `#111815` |
| Main text | `#F3F5E9` |
| Muted text | `#89938A` |
| Primary buttons | `#D9FF79` with dark text |
| Patient/staff token emphasis | `#D9FF79` |
| Called / your turn | `#D9FF79` with dark text |
| Skip and errors | `#FFAD8F` |
| Cancelled status | `#C7AEFA` |
| Display background | `#101715` |
| Display token numbers | `#D9FF79` |
| Display text | `#F3F5E9` |

Statuses retain visible text labels as well as color. Surfaces use solid fills without glows, glass effects, or decorative gradients.

The patient and staff dashboards share the palette. The waiting-room display uses a darker treatment and large, high-contrast token numbers so the current call is easy to see from a distance.

## Layout and components

The patient and staff routes share a dashboard frame: a top navigation bar, an introductory heading with clinic date, route content, and a footer. The header includes the live/offline state and clinic-local clock. Patient navigation links to patient check-in, staff login, and TV display. Staff navigation links to patient view, queue, staff desk, report, and TV display. The footer links back to patient check-in from staff, or to the TV display from patient view.

### Patient check-in — `/`

The page content is a two-column card layout on desktop and tablet:

- **Your visit:** Shows the check-in form when no ticket is saved. The form has a required name, optional phone number, optional call-alert opt-in when available, submit action, and a privacy note. Once checked in, the card becomes a ticket view with status, large token number, estimated wait and people ahead, late-arrival action, cancellation action, and automatic-update note.
- **Ticket states:** A cancellation confirmation replaces the cancel action with explicit keep/cancel choices. Completed, skipped, and cancelled tickets show their final status and a **New visit** action. Busy, error, and success messages appear within the card.
- **At the desk:** Shows the current token/status, an on-air indicator, next-up or queue summary, and a short callout. Empty and offline states use placeholders rather than fabricated values.
- **Call-up alert:** When this visitor's token is called or recalled, a dismissible alert overlays the page with their token and a prompt to come to the front desk.

### Staff console — `/staff`

The staff dashboard places its metrics strip above an action-first operations grid. On wide screens, the current patient and team console lead the first column while the private waiting queue sits beside it. Walk-in and report tools follow, then the Queue Lab simulator. Queue reset stays separate below the operations grid. On phones the sections stack in that order.

| Area | Layout and contents |
| --- | --- |
| **Metrics strip** | Current token, average visit, and completed-today count. When staff is unlocked, it also shows wait-estimate accuracy for on-time and late-adjusted tickets. |
| **Front desk / team console** | Locked state has the staff PIN/passphrase form and hides patient details. Unlocked state leads with the current patient and shows connection status, lock control, **Call next**, **Finish visit**, **Recall**, and **Skip** as applicable. Pending offline actions add sync, retry, and conflict/discard feedback. The patient check-in QR invite appears below the console when available. |
| **Who’s around / queue** | Waiting count; search by name, phone, or token; live patient rows with position, initials, priority, optional phone, late-adjustment marker, and token; priority action; queue footer. Empty, private/locked, and no-search-match states have separate messages. Skipped tickets appear below the list with an **Undo skip** action. Queue rows animate when their order changes. |
| **Walk-in desk** | Locked message before staff authorization; after unlock, a patient-name and optional-phone form with success/error feedback. The action requires a connection. |
| **Daily report** | Locked message before authorization; after unlock, a clinic-date picker, CSV/PDF actions, and metric cards for total check-ins, completed, skipped, cancelled, waiting, called, active, walk-ins, priority patients, average wait, average visit, and busiest hour. Loading and error messages replace the report values when appropriate. The metrics use four columns on wide screens and two on phones. |
| **Queue Lab** | Staff-only, browser-local simulation settings compare first-in, first-out and priority-first wait distributions. It uses no patient records and does not create clinic tokens. |
| **Reset active queue** | Kept visually separate from operational controls. Locked message before authorization; after unlock, a description and **Download Excel & reset queue** action. Busy, success, and error messages are shown in this panel. |

### Waiting-room display — `/display`

This route is a standalone, full-viewport screen rather than part of the dashboard frame:

1. Header with Pulse link, live/offline state, and clinic date.
2. Centered **Now serving** label, oversized token number, and current instruction.
3. **Next token** and **Waiting** summary panel.
4. Footer guidance and voice-announcement toggle.

When offline, the display uses placeholders and explains that queue information will return after reconnecting. It never renders patient names or phone numbers. The token flips briefly when its value changes; reduced-motion preferences disable the animation.

### Unknown route

Unrecognized paths show a simple not-found message and a link back to patient check-in.

### Responsive layout

- Wide screens use the two-column patient and staff layouts, with current patient/actions beside the waiting queue.
- Tablet widths tighten spacing while retaining a multi-column staff layout.
- Narrow phones stack the main cards in one column, compact navigation and metrics, and allow report controls to wrap.
- The TV display preserves the large-token hierarchy and stacks its footer controls on narrow screens.

Cards use dark forest surfaces, restrained borders, and rounded corners to establish hierarchy without changing their controls. The display stays flat and dark with lime token emphasis.

## Motion and accessibility

CSS provides brief ticket/token transitions, called-state emphasis, and button feedback. Queue row reordering uses a short FLIP animation. The stylesheet respects `prefers-reduced-motion`; keyboard focus outlines remain visible.

## Where to make changes

- `client/src/main.jsx` contains the React routes, page structure, and interactive controls.
- `client/src/style.css` contains palette values, panel treatments, responsive rules, focus states, and motion.

The visual layer does not change the app's APIs, Socket.IO events, queue state, or database architecture.
