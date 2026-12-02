const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";
const CHARLIE_UID = "charlie_789";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function validProfile(uid, ts) {
  return {
    userId: uid,
    displayName: "PLAYER_ONE",
    coins: 120,
    voidCoins: 3,
    revives: 1,
    bestDoor: 42,
    totalDoors: 90,
    deaths: 4,
    games: 5,
    wins: 0,
    activeSkin: "default",
    achievements: ["D1", "D10"],
    ownedSkins: ["default"],
    journal: ["rush"],
    createdAt: ts,
    updatedAt: ts,
  };
}

function validRoom(hostId, ts, overrides = {}) {
  return Object.assign({
    hostId,
    hostName: "HOST_NAME",
    name: "HOTEL ROOM 1",
    privateRoom: false,
    hasPasscode: false,
    passcodeHash: "",
    status: "lobby",
    playerCount: 1,
    currentRoom: 0,
    seed: 123456,
    memberUids: [hostId],
    createdAt: ts,
    updatedAt: ts,
  }, overrides);
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  if (testEnv) await testEnv.clearFirestore();
});

test("Unauthenticated reads and writes are rejected across all collections", async () => {
  const unauth = testEnv.unauthenticatedContext().firestore();
  const ts = new Date(Date.now() - 1000);
  await assertFails(unauth.collection("users").doc(ALICE_UID).get());
  await assertFails(unauth.collection("users").doc(ALICE_UID).set(validProfile(ALICE_UID, ts)));
  await assertFails(unauth.collection("leaderboards").where("category", "==", "door").get());
  await assertFails(unauth.collection("rooms").where("privateRoom", "==", false).where("status", "in", ["lobby", "playing"]).get());
});

test("User profile: owner create, partial update, and cross-user isolation", async () => {
  const alice = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bob = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = new Date(Date.now() - 5000);

  await assertSucceeds(alice.collection("users").doc(ALICE_UID).set(validProfile(ALICE_UID, ts)));

  await assertSucceeds(
    alice.collection("users").doc(ALICE_UID).update({
      coins: 250,
      bestDoor: 50,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject immutable createdAt or ghost field
  await assertFails(
    alice.collection("users").doc(ALICE_UID).update({
      createdAt: new Date(Date.now() - 500),
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(
    alice.collection("users").doc(ALICE_UID).update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
  // Reject future timestamp
  await assertFails(
    alice.collection("users").doc(BOB_UID).set(validProfile(BOB_UID, new Date(Date.now() + 60000)))
  );
  // Reject cross-user read/write
  await assertFails(bob.collection("users").doc(ALICE_UID).get());
  await assertFails(bob.collection("users").doc(ALICE_UID).update({ coins: 9999, updatedAt: new Date(Date.now() - 500) }));
});

test("Leaderboards: scoped writes, category filter alignment, reject unfiltered query", async () => {
  const alice = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bob = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = new Date(Date.now() - 2000);

  await assertSucceeds(
    alice.collection("leaderboards").doc(`door_${ALICE_UID}`).set({
      userId: ALICE_UID,
      displayName: "ALICE",
      category: "door",
      score: 52,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Reject wrong doc id or impersonation
  await assertFails(
    bob.collection("leaderboards").doc(`door_${ALICE_UID}`).update({
      score: 100,
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(
    bob.collection("leaderboards").doc(`door_${ALICE_UID}`).set({
      userId: BOB_UID,
      displayName: "BOB",
      category: "door",
      score: 100,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Filtered query matches rule; unfiltered fails
  await assertSucceeds(bob.collection("leaderboards").where("category", "==", "door").get());
  await assertFails(bob.collection("leaderboards").get());
});

test("Multiplayer rooms, players, and chat messages enforce membership and host permissions", async () => {
  const alice = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bob = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlie = testEnv.authenticatedContext(CHARLIE_UID).firestore();
  const ts = new Date(Date.now() - 3000);
  const roomRef = alice.collection("rooms").doc("AB12CD");

  await assertSucceeds(roomRef.set(validRoom(ALICE_UID, ts)));

  // Public server list query succeeds; unfiltered query fails
  await assertSucceeds(
    bob.collection("rooms").where("privateRoom", "==", false).where("status", "in", ["lobby", "playing"]).get()
  );
  await assertFails(bob.collection("rooms").get());

  // Bob joins lobby
  const bobRoomRef = bob.collection("rooms").doc("AB12CD");
  await assertSucceeds(
    bobRoomRef.update({
      memberUids: [ALICE_UID, BOB_UID],
      playerCount: 2,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Non-host cannot change status to playing
  await assertFails(
    bobRoomRef.update({
      status: "playing",
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Host starts game
  await assertSucceeds(
    roomRef.update({
      status: "playing",
      currentRoom: 1,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Players subcollection: Alice writes own player doc, Charlie cannot
  await assertSucceeds(
    roomRef.collection("players").doc(ALICE_UID).set({
      userId: ALICE_UID,
      hostId: ALICE_UID,
      displayName: "ALICE",
      px: 48.0,
      py: 96.0,
      dir: 0,
      roomNum: 1,
      hp: 100,
      hidden: false,
      downed: false,
      coins: 0,
      memberUids: [ALICE_UID, BOB_UID],
      createdAt: ts,
      updatedAt: ts,
    })
  );
  await assertFails(
    charlie.collection("rooms").doc("AB12CD").collection("players").doc(CHARLIE_UID).set({
      userId: CHARLIE_UID,
      hostId: ALICE_UID,
      displayName: "CHARLIE",
      px: 48.0,
      py: 96.0,
      dir: 0,
      roomNum: 1,
      hp: 100,
      hidden: false,
      downed: false,
      coins: 0,
      memberUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Member query with array-contains succeeds; Charlie query returns/fails cleanly
  await assertSucceeds(
    bob.collection("rooms").doc("AB12CD").collection("players").where("memberUids", "array-contains", BOB_UID).get()
  );
  await assertFails(
    charlie.collection("rooms").doc("AB12CD").collection("players").get()
  );

  // Messages subcollection
  await assertSucceeds(
    bob.collection("rooms").doc("AB12CD").collection("messages").doc("msg_1").set({
      userId: BOB_UID,
      senderName: "BOB",
      text: "WATCH OUT FOR RUSH",
      memberUids: [ALICE_UID, BOB_UID],
      createdAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(
    charlie.collection("rooms").doc("AB12CD").collection("messages").where("memberUids", "array-contains", BOB_UID).get()
  );
});
