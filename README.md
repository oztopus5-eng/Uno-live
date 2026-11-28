# UNO LIVE

Real UNO cards, digital table. A phone camera watches the discard pile, the phone runs the UNO rules engine, and an iPad plugged into a projector shows a pixel-art arcade game on the table.

- **`table.html`**: the projector display (iPad). Pixel-art canvas renderer, sound effects, and calibration.
- **`phone.html`**: the camera, card reading, the **game engine**, the turn timer and all settings.
- **`table.html?demo`**: runs a full game on its own using the real engine. Use it to test the projector without a phone.

## What's on the table

| Thing | What it shows |
|---|---|
| Ring of small arrows around the edge | **Active colour** + **direction of play**. They flow slowly, slow down, stop and flip on a Reverse, and get recoloured by a wave from the centre on a Wild. They turn rainbow while someone picks a colour. |
| Purple arrow | **Whose turn it is**. It glides to the next player whenever the engine changes the turn. |
| Countdown badge next to the purple arrow, plus a bar under the player's name | Turn timer (default 5 s). It goes yellow, then orange, then red, and flashes in the last 2 seconds. Shows ⏸ while paused. |
| Name plates | Name and card count. Gets a purple glow plus YOUR TURN for the current player, an UNO badge at 1 card, and gold + WINNER! for the winner. |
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

Big effects queue up so only one dominates at a time, and their sounds stay in step with them.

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
```

Covers the rules engine, including timeouts: skipping, stale timers, reverse direction, wild colour picks, and undo.
