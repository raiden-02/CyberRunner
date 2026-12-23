import { describe, expect, it } from "vitest";
import { makeDeathmatchRoom, makeSearchDestroyRoom, testPlayer } from "./match-test-harness.js";

function startedMatch() {
  const ctx = makeSearchDestroyRoom();
  const second = testPlayer("ghost2");
  second.schema.teamId = "ghosts";
  ctx.room.players.set("ghost2", second);
  ctx.mode.addPlayer("ghost2");
  ctx.mode.getTeamManager().assignToTeam("ghost2", "ghosts");
  ctx.match.startTeamGame();

  const leave = (id: string) => {
    ctx.match.handlePlayerLeave(id);
    ctx.room.players.delete(id);
  };
  return { ...ctx, leave };
}

describe("leaving a Search & Destroy match", () => {
  it.each(["carried", "uploading"])("drops a %s spike where the carrier stood", (spikeState) => {
    const { room, mode, leave } = startedMatch();
    const { state } = room;
    const carrier = room.players.get("ghost")!.schema;
    carrier.x = state.spikeX;
    carrier.z = state.spikeZ;
    mode.getSpikeManager().pickupSpike("ghost", state, carrier);
    state.spikeState = spikeState;
    carrier.x = 3;
    carrier.z = 4;

    leave("ghost");
    expect(state).toMatchObject({ spikeState: "dropped", spikeCarrierId: "", spikeX: 3, spikeZ: 4 });
    expect(state.isRoundActive).toBe(true);

    const teammate = room.players.get("ghost2")!.schema;
    teammate.x = 3;
    teammate.z = 4;
    expect(mode.getSpikeManager().pickupSpike("ghost2", state, teammate)).toBe(true);
  });

  it("leaves a planted spike planted", () => {
    const { room, leave } = startedMatch();
    room.players.get("ghost")!.schema.hasSpike = true;
    room.state.spikeState = "uploaded";
    leave("ghost");
    expect(room.state.spikeState).toBe("uploaded");
  });

  it("ends the round when the last player with lives leaves", () => {
    const { room, match, leave } = startedMatch();
    for (let i = 0; i < 3; i++) match.handlePlayerKill("ghost2", "sentinel");
    expect(room.state.isRoundActive).toBe(true);
    leave("ghost");
    expect(room.state.isRoundActive).toBe(false);
    expect(room.state.roundWinnerTeam).toBe("sentinels");
  });

  it("gives the match to the other team when a side is empty", () => {
    const { room, leave } = startedMatch();
    leave("sentinel");
    expect(room.state).toMatchObject({ isGameOver: true, gameWinnerTeam: "ghosts", lobbyState: "ended" });
  });

  it("does not start a round scheduled before a forfeit", () => {
    const { room, match, leave } = startedMatch();
    for (let i = 0; i < 3; i++) match.handlePlayerKill("sentinel", "ghost");
    leave("sentinel");
    room.flushScheduled();
    expect(room.state.currentRound).toBe(1);

    match.restartGame();
    match.startTeamGame();
    expect(room.state.currentRound).toBe(1);
  });

  it("does not forfeit a solo Forge playtest or a lobby that has not started", () => {
    const solo = makeSearchDestroyRoom({ allowSoloStart: true });
    solo.match.startTeamGame();
    solo.match.handlePlayerLeave("sentinel");
    expect(solo.room.state.isGameOver).toBe(false);

    const waiting = makeSearchDestroyRoom();
    waiting.match.handlePlayerLeave("sentinel");
    expect(waiting.room.state.lobbyState).toBe("waiting");
  });
});

it("ignores an unknown team instead of removing the player from theirs", () => {
  const teams = makeSearchDestroyRoom().mode.getTeamManager();
  expect(teams.assignToTeam("ghost", "spectators" as never)).toBe(false);
  expect(teams.getTeamPlayers("ghosts")).toEqual(["ghost"]);
});

it("announces one winner when two players reach the score limit in the same tick", () => {
  const { room, match } = makeDeathmatchRoom(["a", "b"]);
  for (const id of ["a", "b"]) room.players.get(id)!.schema.kills = room.state.scoreLimit - 1;
  match.handlePlayerKill("b", "a");
  match.handlePlayerKill("a", "b");
  expect(room.broadcasts.filter((b) => b.type === "game_over")).toHaveLength(1);
  expect(room.state.winnerId).toBe("a");
});
