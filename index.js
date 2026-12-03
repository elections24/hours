"use strict";
const {initializeApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {registeredCallback} = require("./registration");

initializeApp();
exports.wardRegistrationCallback = onCall({
  region: "us-central1", maxInstances: 5, timeoutSeconds: 30
}, async request => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in again.");
  const id = request.data?.requestId;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) {
    throw new HttpsError("invalid-argument", "Invalid request.");
  }
  const db = getFirestore();
  const result = await db.runTransaction(async tx => {
    const read = async (...paths) => {
      const snapshots = await tx.getAll(...paths.map(path => db.doc(path)));
      return snapshots.map(snap => snap.data());
    };
    return registeredCallback(request.auth.uid, id, read);
  }, {readOnly: true});
  if (!result) throw new HttpsError("permission-denied", "Request outside your assignment.");
  return result;
});
