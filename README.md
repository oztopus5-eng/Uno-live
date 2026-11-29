# UNO LIVE

Real UNO cards, digital table. A phone camera watches the discard pile, the phone runs the UNO rules engine, and an iPad plugged into a projector shows a pixel-art arcade game on the table.

- **`table.html`**: the projector display (iPad). Pixel-art canvas renderer, sound effects, and calibration.
- **`phone.html`**: the camera, card reading, the **game engine**, the turn timer and all settings.
- **`ghost.html`**: a remote ghost player's screen (private hand, draw, pass, UNO).
- **`table.html?demo`**: runs a full game on its own using the real engine. Use it to test the projector without a phone.

## What's on the table

| Thing | What it shows |
|---|---|
| Ring of small arrows around the edge | **Active colour** + **direction of play**. They flow slowly, slow down, stop and flip on a Reverse, and get recoloured by a wave from the centre on a Wild. They turn rainbow while someone picks a colour. |
| Purple arrow | **Whose turn it is**. It glides to the next player whenever the engine changes the turn. |
| Countdown badge next to the purple arrow, plus a bar under the player's name | Turn timer (default 5 s). It goes yellow, then orange, then red, and flashes in the last 2 seconds. Shows ⏸ while paused. |
| Name plates | Name and card count. They pop in one by one at the start of a round and bounce when the turn arrives. Gets a purple glow plus YOUR TURN for the current player, an UNO badge at 1 card, and gold + WINNER! for the winner. |
| Centre | A ring in the active colour. The middle stays **dark** in "Keep clear" mode so projector light doesn't confuse the camera, and mini discard cards sit beside it. In "Show card" mode a pixel version of the discard card floats there. |

Card effects play **at the affected player's seat**, using the player index the engine sends:

- **Skip**: a ⊘ stamp and "SKIP!" at the skipped player, and their plate dims.
- **+2**: two cards fly to the player, then "+2" lands with an impact. Their card count goes up as each card lands.
- **+4 / Wild +4**: four cards fly in, then a comic starburst explosion, screen shake, and the plate gets knocked back and wobbles. "KA-BLAM!"
- **Reverse**: arrows spin around the centre and the edge arrows brake, stop, flip and speed off the other way.
- **Wild**: four colours orbit the centre, the chosen one wins, and a colour wave washes over the table recolouring the arrows.
- **UNO**: a colour-cycling "UNO!" at that player.
- **Time's up**: a flashing "TIME'S UP!" at that player, then they're skipped.
- **Win**: the winner's name, round and win count, pixel fireworks and confetti.

- **Any card played**: the card flies from the player's seat into the pile and lands with a colour shockwave.
- **Skip** also fires pixel lightning from the pile to the player. **+2 / +4** add shockwaves, and +4 adds pixel debris and a quick flash.
- **Reverse** also sends two energy comets racing round the arrow ring in the new direction.
- **Wild**: a rainbow wave sweeps the table first, then the chosen colour washes over it.
- **UNO** also gets a huge colour-cycling UNO! in the centre (readable from both sides), confetti and fireworks.
- **Win** adds rotating spotlight rays behind the winner, shockwaves and a flash.

Big effects queue up so only one dominates at a time, and their sounds stay in step with them. Flashes never light the pile itself, so the camera isn't affected.

## Fair play (camera checks)

The engine never takes the camera's word for anything it isn't sure of:

- **Illegal plays** are refused. A clear reading of a card that doesn't match (wrong colour/number, a card before the wild colour is picked) shows **ILLEGAL PLAY!** at that player's seat, with what was needed, and pauses the game. The warning stays until the card is taken off (the camera sees the old top card again), the player swaps it for a legal card, or the host taps **Card taken back / Misread / Allow anyway** on the phone. "Allow anyway" is logged as a rules override.
- **Locked plays**: once a play is accepted it can't silently change. If a player lifts their card back up after the next turn has started, the projector shows **PUT IT BACK!**; if they put a different card down, **SWITCHED CARD!**. The host can wait for the original, keep the original, or allow the change (logged). Very fast swaps (a new card within 2.5 s that only fits the card underneath) are caught too.
- **Card backs** (black card, red oval, no green/blue) are recognised and never read as a card. Cards cut off by the edge of the camera view are ignored. If your backs still get misread, put one face down on the pile and tap **BACK** in the Teach tab.
- **Draw pile**: tap **▦ Draw pile** on the camera view and drag a box around the face-down deck (keep it apart from the discard pile). A hand reaching in and out = one card for the current player. Pick-ups after a +2/+4 aren't counted twice. If the hand also moved over the discard pile, the draw is marked unsure.
- **Card counts you can trust**: a count turns into **7?** when the engine had to guess (someone passed with no recorded draw, an unsure draw). Tap it to type the real number. **UNO!** is only announced at exactly 1 card with a sure count, otherwise the phone asks "Is X down to 1 card?". A winner is only crowned at 0 with a sure count, otherwise the table shows **LAST CARD? CHECKING…** and the phone asks you to confirm.
- **Voice colours**: Setup → 🎤 Voice colour. After a Wild or Wild +4 the phone listens for "red / yellow / green / blue". One clear colour is applied (with the usual colour wave). Two colours or nothing clear → **SAY IT AGAIN!** on the table. Tapping a colour always works too. iPhone needs Siri & Dictation turned on (Safari); Android uses Chrome.
- **Event history** (Play tab → Full history): every locked play, warning, correction, override, undo and count check, with times. Undo can't erase it.

## Ghost players (remote seats)

Someone who isn't at the table (another state, another country) can join as a **ghost player** and play with their own private hand.

1. **Phone → Players**: tick 👻 next to the seat the remote player should have, then **Start new game** (or **Apply without restarting** mid-game).
2. The **👻 Ghost players** box shows a QR code, the room code and a **Send invite** button. The remote player opens `ghost.html` (or the link), types their name and joins. If there are several ghost seats they pick one.
3. Their device shows the top card, every player's card count, whose turn it is, the timer and **their own cards**. They tap a card to play it (a Wild asks for the colour first), or **Draw**, then play the drawn card or **Pass**, and can call **UNO!**.

How it fits together:

- The **game engine on the host phone** is still the only source of truth. Ghost moves go to it and are checked against the same rules (and are undoable like any other move).
- Ghost cards are **virtual**, dealt from a standard 108-card deck. Only the ghost's own device ever receives them; the projector and the other phone never get the faces.
- The **projector** shows a floating ghost and a fan of face-down cards at their seat. Cards fly from the deck to the fan when they draw, and a card flies from the fan to the pile, flipping face up, when they play.
- A card a ghost played isn't on the real pile, so it's shown **beside the pile, larger, with a purple ring and a ghost**. Table players play on top of it as normal; the camera then reads the next real card.
- **Connection drops**: the ghost's page reconnects by itself and gets the same seat back (the seat is tied to that device). The projector shows OFFLINE at the seat meanwhile. If they switch device, the host taps **Free seat**.
- **Ghost turns** get their own countdown (default 20 s, **Players → Seconds per ghost turn**). If a ghost is offline on their turn, the timer skips them so the table isn't stuck.
- Remote play uses the PeerJS cloud server to connect and its TURN relay when a direct connection isn't possible (e.g. mobile data), so the remote player needs no setup.

Try it without a phone: `table.html?demo&ghost=3` makes seat 3 a ghost in the demo game.

## Turn timer

The countdown runs **in the game engine on the phone**, not on the projector:

- A new countdown starts every time the engine starts a new turn. Each turn has a sequence number, so an old timer can never skip the wrong turn.
- It **pauses** while a camera reading is waiting for confirmation or the card picker is open. When it hits zero while the camera can see a card settling on the pile, it waits up to 1.2 s before skipping. So it won't skip someone who just played.
- At zero the engine calls `game.timeout()`. That skips the player, logs it, and can be undone like any other move.
- **Phone → Setup → Turn timer** lets you turn it on or off, pick the seconds (3–30) and turn the ticking sound on or off. Changes apply from the next turn.

## Sound

All sounds are original chiptune effects generated live (Web Audio), so there are no audio files to license. They play on the iPad, so connect the projector's or a speaker's audio there. Use **Phone → Setup → Sound** to turn sound on or off, set the volume, or play a test sound. Press **M** on a keyboard attached to the table display to mute it.

iPad Safari only plays sound after a tap, so tap **Tap to start** on the table screen once.

## Setup (iPad + phone + projector)

1. Put these files on GitHub Pages (or any HTTPS host).
2. **iPad**: connect it to the projector (USB-C/Lightning → HDMI). Open `table.html`, then tap **Tap to start**. For a true fullscreen, use Share → **Add to Home Screen** and open it from there.
3. **Phone**: scan the QR code on the projected screen. Mount it 50–80 cm above the pile, looking down.
4. **Phone → Table tab**:
   - Pick the table shape: rectangle, square, circle, oval, or custom (drag the points). Enter its size.
   - Turn on **Show calibration grid** and drag the 4 corners until the outline matches the table edges.
   - The **Test pattern** menu has: alignment grid, colour bars + focus checker, all-white (to see where the light reaches), and seats + arrow path.
   - Adjust the safe margin, seat rotation, text size, seat order, table centre mode and display mode (**Full game** or **Minimal**).
   - Use the **Test** buttons to preview every effect on the table.

### Software vs. moving the projector

- **Fixed in software:** keystone (corner pin), position, rotation, scale-down, table shape mask, margins, where seats go, and text direction.
- **Needs the projector moved:** a picture bigger than the projector's image, focus, brightness, shadows from heads and hands, and edges the light doesn't reach.

### Using a computer instead of the iPad

Any computer with Chrome, Edge or Safari works as the table display. Open `table.html`, extend the desktop onto the projector (Windows: **Win + P → Extend**), drag the window onto the projector and press **F** for fullscreen. Your own screen stays free.

## Tests

```
node tests/game.test.mjs
node tests/ghost.test.mjs
node tests/watch.test.mjs
node tests/voice.test.mjs
```

Covers the rules engine (illegal plays, locked plays and amendments, UNO / winner confirmation, draw counting, timeouts, undo), card switching and take-back detection, the draw-pile watcher, and voice colour parsing.
