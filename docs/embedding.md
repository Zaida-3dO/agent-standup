# Showing the board inside a desktop app

The contract between the board and an app that shows it in a frame: who may frame it, what the framed page looks like,
the messages the two exchange, the record of which chats belong to an item, and the links back into the app. An app
is built against this document.

## Who may frame the board

`STANDUP_APP_ORIGINS` — a comma-separated list of origins, **empty by default**. It is an environment variable and not
a setting, so nothing reachable through the API or a tool can widen it.

```
STANDUP_APP_ORIGINS=http://app.localhost,app://localhost
```

- An entry is `scheme://host[:port]` and nothing else: no path, trailing slash, wildcard or user. Anything else is left
  out, and the server logs how many entries it left out at startup.
- `file:`, `data:`, `blob:`, `about:` and `javascript:` are refused. A document with the origin `null` can never be
  listed, so an app has to serve its own page from a real origin.
- Every page sends `Content-Security-Policy: frame-ancestors 'self' <list>`. With an empty list nothing outside the
  board can frame it.
- `GET /embed/config` answers `{ "origins": [...] }`, the same list, for the framed page. It holds nothing secret.

Listing an origin trusts it with the board as the person using it sees it. The board has no sign-in of its own
(SCHEMA.md §19), so whatever can reach it still has to be kept to people who may use it.

## Embedded mode

Load any page with `?embed=1` in a frame. The sidebar and top strip are dropped, and the page stays that way across
navigation, including a full page load inside the same frame. In an ordinary tab the flag does nothing.

## Messages

`postMessage` both ways. Every message is a flat object:

```
{ "protocol": "board-embed", "v": 1, "type": "<type>", ...fields }
```

**What the board accepts:** only from its parent window, only from a listed origin, and only a message that matches
its type exactly. An unknown field, a wrong type or an unknown `type` drops the whole message, silently.

**Where the board posts:** never to `"*"`. `ready` is posted once to each listed origin by name, so the browser
delivers it only if the parent really is that origin. Everything after goes to the origin that sent `hello`. With an
empty list the board posts nothing at all.

### The handshake

1. The app adds its `message` listener, then loads the board in a frame.
2. The board sends `ready`.
3. The app checks `event.origin` is the board's and `event.source` is its frame, and answers `hello`, naming the
   board's origin as the target.

Until `hello` is accepted, the board reads nothing else and sends nothing else. A full page load inside the frame
starts again at `ready`, so answer every `ready`.

### Board to app

| `type`         | Fields                                                      | When                                                                                                                       |
| -------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ready`        | `app` (`"agent-standup"`), `path`, `capabilities` (strings) | The page has loaded in a frame.                                                                                            |
| `navigated`    | `path`, `title`, `itemId?`                                  | After `hello`, on every new page, and again when the page's heading arrives or changes. `itemId` is set on an item's page. |
| `openExternal` | `url` (absolute, `http` or `https`)                         | The reader followed a link that leaves the board. The board does not open it.                                              |
| `hostShortcut` | `key`, `meta`, `ctrl`, `shift`, `alt`                       | The reader pressed a combination the app reserved. The board does nothing else with it.                                    |
| `ask`          | `itemId`, `chat`: `{ app, machine, chatId }` or `"new"`     | The reader pressed "Ask here" or "Ask in a new chat" on an item.                                                           |

`capabilities` is `["navigate", "invalidate", "theme", "profile", "hostShortcut", "openExternal", "ask"]`.

### App to board

| `type`       | Fields                                                                                                                   | Effect                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `hello`      | `host`: `{ label, scheme }`; `theme`: `"dark"`, `"light"` or `null`; `profileId`: string or `null`; `reservedShortcuts?` | Names the app. `null` leaves the theme or the profile as it is.                       |
| `navigate`   | `path`                                                                                                                   | Goes there, if `path` is on the list below.                                           |
| `active`     | `visible` (boolean)                                                                                                      | Says whether the panel is showing. Refreshes asked for while hidden happen on return. |
| `invalidate` | —                                                                                                                        | Re-reads the page's data. Waits while the reader is in a text field.                  |

- `host.label` is 1 to 40 characters, shown as "Open in <label>".
- `host.scheme` matches `[a-z][a-z0-9+.-]{0,31}` and is not `http`, `https`, `javascript`, `data`, `file`, `vbscript`,
  `blob` or `about`. A `hello` with any other scheme is dropped whole.
- `reservedShortcuts` is up to 64 of `{ key, meta?, ctrl?, shift?, alt? }`, `key` as `KeyboardEvent.key` (any case).
  The modifiers must match exactly. A key reserved with no `meta`, `ctrl` or `alt` is not taken while the reader is
  typing in a field.

`navigate` accepts these paths and no others, with no query or fragment: `/`, `/activity`, `/board`, `/budget`,
`/cost`, `/fleet`, `/needs-you`, `/projects`, `/settings`, `/projects/<id>`, `/items/<id>`.

## Item chats

An item can list the chats in the app that are about it. The board stores the pointer and never reads a chat.

`chat_link` is the operation: the MCP tool of that name, or `POST /api/items/{id}/chats` with a bearer token.

| Field     |                                                                |
| --------- | -------------------------------------------------------------- |
| `action`  | `"link"` (default) or `"unlink"`                               |
| `itemId`  | the item (a short id works; over HTTP it is the path)          |
| `app`     | the app's name: letters, digits, `.`, `_`, `~`, `-`            |
| `machine` | where the chat lives, up to 128 characters                     |
| `chatId`  | the chat's id there, same characters as `app`                  |
| `title`   | optional, up to 200 characters; left out, the stored one stays |

`(item, app, machine, chatId)` names one link: linking again updates the title. An item holds at most 50. The item's
page and `get_item` with detail list them.

## Links into the app

Shown only once `hello` has named a scheme:

| Link                                             | Opens               |
| ------------------------------------------------ | ------------------- |
| `<scheme>://board/items/<itemId>`                | the item            |
| `<scheme>://board/items/<itemId>/chats/<chatId>` | one of its chats    |
| `<scheme>://board/items/<itemId>/new`            | a new chat about it |

The app registers the scheme and checks what it is handed: these links are text anybody can write.
