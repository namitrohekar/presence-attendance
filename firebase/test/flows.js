// The Firestore transactions the Android app performs, written once so the
// rules tests can replay them exactly. Every document is built from
// contracts/documents.json, the same field lists the app's mappers are held
// to by MapperContractTest, so app, contract and rules cannot drift apart.
//
// Each function makes the same client-side checks as the app and resolves to
// the outcome the app would show. Tests that need to hit a rule directly
// write their own unchecked batches instead.

const fs = require('fs');
const path = require('path');
const {
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  updateDoc,
  where,
  serverTimestamp,
  setDoc,
  Timestamp,
} = require('firebase/firestore');
const { CONTRACTS_DIR } = require('./helpers');

const contract = JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, 'documents.json'), 'utf8'));

/** A document with exactly the contract's fields for a shape, plus any optional ones given. */
function build(shape, values, optional = {}) {
  const out = {};
  for (const field of contract[shape].split(',')) {
    if (!(field in values)) {
      throw new Error(`${shape}.${field} is in the contract but the caller gave no value`);
    }
    out[field] = values[field];
  }
  const allowed = (contract[`${shape}.optional`] ?? '').split(',');
  for (const [field, value] of Object.entries(optional)) {
    if (!allowed.includes(field)) {
      throw new Error(`${shape}.${field} is not an optional field in the contract`);
    }
    out[field] = value;
  }
  return out;
}

const entryRef = (db, email) => doc(db, 'studentRegistry', email.toLowerCase());
const indexRef = (db, cohort, rollNo) => doc(db, 'rollIndex', `${cohort}_${rollNo}`);

/** The day part of an alert id, as the rules derive it from the server clock (UTC). */
function utcDay(date = new Date()) {
  return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`;
}

/** The fixed id of the audit record for the next change to a roster entry. */
function correctionId(entry) {
  return `${entry.email}_${entry.addedAt.toMillis()}_${entry.revision + 1}`;
}

/**
 * Runs a transaction and, if the rules refuse it, runs it once more.
 *
 * When two clients race, the loser's write is evaluated against the winner's
 * committed data and is denied by the rules rather than retried by the SDK.
 * The denial says nothing about why, so the flow reads again: the second run
 * sees the new state and returns the precise outcome without writing.
 */
async function decideAgainIfDenied(db, body) {
  try {
    return await runTransaction(db, body);
  } catch (error) {
    if (error.code !== 'permission-denied') {
      throw error;
    }
    return runTransaction(db, body);
  }
}

/**
 * Sign-in: write the profile of an allowlisted teacher. The app proposes this
 * first; a denial means the account is not faculty.
 */
function writeFacultyProfile(db, user) {
  const ref = doc(db, 'users', user.uid);
  return runTransaction(db, async (tx) => {
    const identity = { name: user.name, email: user.email, role: 'FACULTY' };
    if ((await tx.get(ref)).exists()) {
      tx.update(ref, identity);
    } else {
      tx.set(ref, build('users', { ...identity, createdAt: serverTimestamp() }));
    }
  });
}

/** The details a roster entry keeps about a student: the name, and a lab group if any. */
function details(who) {
  return {
    name: who.name,
    ...(who.labGroup === undefined ? {} : { labGroup: who.labGroup }),
  };
}

/**
 * Faculty add one student: roster entry and roll index together.
 * Resolves to ADDED, EMAIL_EXISTS or ROLL_TAKEN. Nothing is overwritten.
 */
function addStudent(db, teacher, who) {
  const entry = entryRef(db, who.email);
  const index = indexRef(db, who.cohort, who.rollNo);
  return decideAgainIfDenied(db, async (tx) => {
    if ((await tx.get(entry)).exists()) {
      return 'EMAIL_EXISTS';
    }
    if ((await tx.get(index)).exists()) {
      return 'ROLL_TAKEN';
    }
    const { labGroup, ...required } = details(who);
    tx.set(
      entry,
      build(
        'studentRegistry',
        {
          email: who.email,
          rollNo: who.rollNo,
          cohort: who.cohort,
          ...required,
          addedBy: teacher.uid,
          addedAt: serverTimestamp(),
          revision: 0,
        },
        labGroup === undefined ? {} : { labGroup },
      ),
    );
    tx.set(index, build('rollIndex', { email: who.email }));
    return 'ADDED';
  });
}

/**
 * A student registers by entering their roll number once. The email is the
 * sign-in token's, never typed. Resolves to REGISTERED, NOT_ON_REGISTER,
 * DUPLICATE_CLAIM or ROLL_MISMATCH.
 */
function register(db, who, enteredRollNo, deviceId = deviceOf(who.uid)) {
  const entry = entryRef(db, who.email);
  const profile = doc(db, 'users', who.uid);
  return decideAgainIfDenied(db, async (tx) => {
    const entrySnapshot = await tx.get(entry);
    if (!entrySnapshot.exists()) {
      return 'NOT_ON_REGISTER';
    }
    const roster = entrySnapshot.data();
    if (roster.registeredUid && roster.registeredUid !== who.uid) {
      return 'DUPLICATE_CLAIM';
    }
    if (roster.rollNo !== enteredRollNo) {
      return 'ROLL_MISMATCH';
    }
    const profileExists = (await tx.get(profile)).exists();
    if (!roster.registeredUid) {
      tx.update(
        entry,
        build('studentRegistry.claim', { registeredUid: who.uid, registeredAt: serverTimestamp() }),
      );
    }
    // The profile takes the roster's roll number and cohort, not what was typed.
    const fields = {
      name: who.name,
      email: who.email,
      role: 'STUDENT',
      rollNo: roster.rollNo,
      cohort: roster.cohort,
    };
    if (profileExists) {
      tx.update(profile, { ...fields, deviceId });
    } else {
      tx.set(
        profile,
        build('users.student', { ...fields, createdAt: serverTimestamp() }, { deviceId }),
      );
    }
    return 'REGISTERED';
  });
}

/** A registered student joins a course. Resolves to false when already a member. */
function joinCourse(db, who, info) {
  const ref = doc(db, 'memberships', `${info.courseId}_${who.uid}`);
  return runTransaction(db, async (tx) => {
    if ((await tx.get(ref)).exists()) {
      return false;
    }
    tx.set(
      ref,
      build('memberships', {
        courseId: info.courseId,
        teacherId: info.teacherId,
        studentId: who.uid,
        name: who.name,
        email: who.email,
        rollNo: who.rollNo,
        cohort: who.cohort,
        joinCode: info.code,
        joinedAt: serverTimestamp(),
      }),
    );
    return true;
  });
}

/**
 * Faculty change an existing roster entry, atomically with its audit record.
 * action is UPDATE (new rollNo and/or cohort), RELEASE (free the claim) or
 * REMOVE. Resolves to DONE, NOT_FOUND or ROLL_TAKEN.
 */
function correct(db, teacher, email, action, reason, change = {}) {
  const entry = entryRef(db, email);
  return runTransaction(db, async (tx) => {
    const snapshot = await tx.get(entry);
    if (!snapshot.exists()) {
      return 'NOT_FOUND';
    }
    const before = snapshot.data();
    const after = {
      rollNo: change.rollNo ?? before.rollNo,
      cohort: change.cohort ?? before.cohort,
    };
    const oldIndex = indexRef(db, before.cohort, before.rollNo);
    const newIndex = indexRef(db, after.cohort, after.rollNo);
    if (action === 'UPDATE' && (await tx.get(newIndex)).exists()) {
      return 'ROLL_TAKEN';
    }
    const optional = action === 'REMOVE' ? {} : { afterRollNo: after.rollNo, afterCohort: after.cohort };
    if (before.registeredUid) {
      optional.releasedUid = before.registeredUid;
    }
    tx.set(
      doc(db, 'registryCorrections', correctionId(before)),
      build(
        'registryCorrections',
        {
          email: before.email,
          action,
          reason,
          correctedBy: teacher.uid,
          correctedAt: serverTimestamp(),
          beforeRollNo: before.rollNo,
          beforeCohort: before.cohort,
        },
        optional,
      ),
    );
    if (action === 'REMOVE') {
      tx.delete(entry);
      tx.delete(oldIndex);
      return 'DONE';
    }
    // A full replace: the claim fields are dropped, so the student registers
    // again. The details are kept as they were; an entry added before names
    // were kept has none, so it is rebuilt field by field rather than with
    // build(), which needs every contract field.
    const corrected = {
      email: before.email,
      rollNo: after.rollNo,
      cohort: after.cohort,
      addedBy: before.addedBy,
      addedAt: before.addedAt,
      revision: before.revision + 1,
    };
    for (const field of ['name', 'labGroup']) {
      if (field in before) {
        corrected[field] = before[field];
      }
    }
    tx.set(entry, corrected);
    if (action === 'UPDATE') {
      tx.delete(oldIndex);
      tx.set(newIndex, build('rollIndex', { email: before.email }));
    }
    return 'DONE';
  });
}

/**
 * The HOD changes a student's name or lab group. The registration and the
 * revision are untouched. A lab group of null removes it. Resolves to DONE or
 * NOT_FOUND.
 */
function updateDetails(db, email, change) {
  const entry = entryRef(db, email);
  return runTransaction(db, async (tx) => {
    if (!(await tx.get(entry)).exists()) {
      return 'NOT_FOUND';
    }
    const fields = { name: change.name };
    if (change.labGroup !== undefined) {
      fields.labGroup = change.labGroup === null ? deleteField() : change.labGroup;
    }
    tx.update(entry, fields);
    return 'DONE';
  });
}

/** The id of a batch: the programme and the start year's last two digits. */
function batchId(programme, startYear) {
  return `${programme}${startYear - 2000}`;
}

/**
 * The HOD creates a batch in its first semester. Resolves to CREATED or
 * EXISTS; an existing batch is never overwritten.
 */
function createBatch(db, hod, batch) {
  const ref = doc(db, 'batches', batchId(batch.programme, batch.startYear));
  return runTransaction(db, async (tx) => {
    if ((await tx.get(ref)).exists()) {
      return 'EXISTS';
    }
    tx.set(
      ref,
      build('batches', {
        programme: batch.programme,
        startYear: batch.startYear,
        years: batch.years,
        semester: 1,
        intake: batch.intake,
        labGroups: batch.labGroups,
        createdBy: hod.uid,
        createdAt: serverTimestamp(),
      }),
    );
    return 'CREATED';
  });
}

/** The HOD changes a batch's semester, intake, lab groups or length. DONE or NOT_FOUND. */
function updateBatch(db, id, change) {
  const ref = doc(db, 'batches', id);
  return runTransaction(db, async (tx) => {
    if (!(await tx.get(ref)).exists()) {
      return 'NOT_FOUND';
    }
    tx.update(ref, change);
    return 'DONE';
  });
}

/** The HOD adds someone to the faculty list. ADDED or EXISTS. */
function addFaculty(db, hod, member) {
  const ref = doc(db, 'faculty', member.email.toLowerCase());
  return runTransaction(db, async (tx) => {
    if ((await tx.get(ref)).exists()) {
      return 'EXISTS';
    }
    tx.set(
      ref,
      build('faculty', {
        email: member.email.toLowerCase(),
        name: member.name,
        initials: member.initials,
        addedBy: hod.uid,
        addedAt: serverTimestamp(),
      }),
    );
    return 'ADDED';
  });
}

/**
 * The account whose attempt was rejected reports it. Best effort in the app:
 * a failure here is ignored. `extra` may carry enteredRollNo.
 */
function reportAlert(db, who, type, audience, extra = {}) {
  const id = `${who.uid}_${type}_${utcDay()}`;
  return setDoc(
    doc(db, 'identityAlerts', id),
    build(
      'identityAlerts',
      {
        type,
        email: who.email.toLowerCase(),
        uid: who.uid,
        audience,
        createdAt: serverTimestamp(),
      },
      extra,
    ),
  );
}

/** FirestoreSessionRepository.startSession: the device picks the end, the server the start. */
function startSession(db, teacher, sessionId, courseId, durationMin, geofence) {
  const ref = doc(db, 'sessions', sessionId);
  return runTransaction(db, async (tx) => {
    tx.set(
      ref,
      build('sessions', {
        courseId,
        teacherId: teacher.uid,
        status: 'ACTIVE',
        startedAt: serverTimestamp(),
        endsAt: Timestamp.fromMillis(Date.now() + durationMin * 60 * 1000),
        geofence: build('sessions.geofence', geofence),
      }),
    );
  });
}

/** FirestoreSessionRepository.writeToken: a blind write in a transaction, so it never queues. */
function writeToken(db, sessionId, token) {
  const ref = doc(db, 'sessions', sessionId, 'tokens', token);
  return runTransaction(db, async (tx) => {
    tx.set(ref, build('tokens', { validFrom: serverTimestamp() }));
  });
}

/**
 * FirestoreSessionRepository.endSession. Ending early stamps the server time; closing an
 * expired session leaves the end alone. The app tries the form its own clock suggests and, if
 * the rules refuse it, the other one. Resolves to ENDED_EARLY, CLOSED or ALREADY_ENDED.
 */
async function endSession(db, sessionId) {
  const ref = doc(db, 'sessions', sessionId);
  const attempt = (followOwnClock) =>
    runTransaction(db, async (tx) => {
      const session = (await tx.get(ref)).data();
      if (session.status === 'ENDED') {
        return 'ALREADY_ENDED';
      }
      const stillRunning = Date.now() < session.endsAt.toMillis();
      if (stillRunning === followOwnClock) {
        tx.update(ref, { status: 'ENDED', endsAt: serverTimestamp() });
        return 'ENDED_EARLY';
      }
      tx.update(ref, { status: 'ENDED' });
      return 'CLOSED';
    });
  try {
    return await attempt(true);
  } catch (error) {
    if (error.code !== 'permission-denied') {
      throw error;
    }
    return attempt(false);
  }
}

/**
 * FirestoreAttendanceRepository.correct: a teacher sets a student's status by hand, with a reason.
 * status is MANUAL_PRESENT, MANUAL_ABSENT or REVOKED. hasRecord comes from the live roster: a
 * teacher cannot read a record that does not exist. An existing record is read inside the
 * transaction for its status and revision; the change and its history entry are written
 * together. Resolves to true if something was written, false if there was nothing to change.
 */
function correctAttendance(db, teacher, courseId, sessionId, studentId, hasRecord, status, note) {
  if (!hasRecord && status !== 'MANUAL_PRESENT') {
    return Promise.resolve(false);
  }
  const recordId = `${sessionId}_${studentId}`;
  const ref = doc(db, 'attendance', recordId);
  return runTransaction(db, async (tx) => {
    let from = 'NONE';
    let revision = 1;
    const change = (rev) =>
      build('attendance.correction', {
        status,
        note,
        updatedBy: teacher.uid,
        updatedAt: serverTimestamp(),
        revision: rev,
      });
    if (hasRecord) {
      const before = (await tx.get(ref)).data();
      from = before.status;
      revision = (before.revision ?? 0) + 1;
      tx.update(ref, change(revision));
    } else {
      tx.set(
        ref,
        build('attendance.manual', {
          ...change(1),
          sessionId,
          courseId,
          teacherId: teacher.uid,
          studentId,
          source: 'MANUAL',
          markedAt: serverTimestamp(),
        }),
      );
    }
    tx.set(
      doc(db, 'attendanceChanges', `${recordId}_${revision}`),
      build('attendanceChanges', {
        recordId,
        revision,
        teacherId: teacher.uid,
        studentId,
        from,
        to: status,
        note,
        by: teacher.uid,
        at: serverTimestamp(),
      }),
    );
    return true;
  });
}

/** FirestoreSessionRepository.setHeadcount: how many people the teacher counted in the room. */
function setHeadcount(db, sessionId, headcount) {
  const ref = doc(db, 'sessions', sessionId);
  return runTransaction(db, async (tx) => {
    await tx.get(ref);
    tx.update(ref, { headcount });
    return headcount;
  });
}

/** The phone a fixture student marks from, unless a test says otherwise. */
const deviceOf = (uid) => `${uid}Phone0000000000000000`.slice(0, 22);

/**
 * FirestoreAttendanceRepository.write: creates the mark and claims the phone in one transaction.
 * Resolves to MARKED, ALREADY_MARKED, or DEVICE_USED when another student has already marked
 * this session from the same phone; rejects if the rules refuse it.
 */
function writeMark(db, studentId, sessionId, deviceId, document) {
  const ref = doc(db, 'attendance', `${sessionId}_${studentId}`);
  const claim = doc(db, 'sessions', sessionId, 'devices', deviceId);
  // One write when all is well; the reads only explain a refusal.
  return runTransaction(db, async (tx) => {
    tx.set(ref, document);
    tx.set(claim, build('sessions.devices', { studentId }));
    return 'MARKED';
  }).catch(async (error) => {
    if (error.code !== 'permission-denied') {
      throw error;
    }
    if ((await getDoc(ref)).exists()) {
      return 'ALREADY_MARKED';
    }
    const claimed = await getDoc(claim).catch(() => null);
    if (claimed && claimed.exists() && claimed.data().studentId !== studentId) {
      return 'DEVICE_USED';
    }
    throw error;
  });
}

/** FirestoreAttendanceRepository.markLive: the student's mark, after the app's own checks. */
function markLive(db, student, session, token, fix, deviceId = deviceOf(student.uid)) {
  return writeMark(
    db,
    student.uid,
    session.id,
    deviceId,
    build('attendance.live', {
      sessionId: session.id,
      courseId: session.courseId,
      teacherId: session.teacherId,
      studentId: student.uid,
      status: 'PRESENT',
      source: 'LIVE',
      token,
      markedAt: serverTimestamp(),
      lat: fix.lat,
      lng: fix.lng,
      accuracyM: fix.accuracyM,
      deviceId,
    }),
  );
}

/** FirestoreAttendanceRepository.markQueued: a scan saved earlier, sent with its scan time. */
function markQueued(db, session, mark, deviceId = deviceOf(mark.studentId)) {
  return writeMark(
    db,
    mark.studentId,
    session.id,
    deviceId,
    build('attendance.queued', {
      sessionId: session.id,
      courseId: session.courseId,
      teacherId: session.teacherId,
      studentId: mark.studentId,
      status: 'LATE_SYNC',
      source: 'QUEUED',
      token: mark.token,
      markedAt: serverTimestamp(),
      scannedAt: Timestamp.fromMillis(mark.scannedAtMillis),
      lat: mark.lat,
      lng: mark.lng,
      accuracyM: mark.accuracyM,
      deviceId,
    }),
  );
}

/** The id of a subject: batch, semester, code and, for a lab, the lab group. */
function subjectId(batch, semester, code, labGroup) {
  return `${batch}S${semester}${code.replace(/[^A-Za-z0-9]/g, '')}${labGroup > 0 ? `G${labGroup}` : ''}`;
}

/**
 * The HOD saves one subject from a timetable import. A new one is created
 * unclaimed; an existing one gets the new name or teacher, and a new teacher
 * starts unclaimed. Resolves to CREATED, UPDATED or UNCHANGED.
 */
function saveSubject(db, hod, subject) {
  const id = subjectId(subject.batchId, subject.semester, subject.code, subject.labGroup);
  const ref = doc(db, 'courses', id);
  return runTransaction(db, async (tx) => {
    const current = await tx.get(ref);
    if (!current.exists()) {
      tx.set(
        ref,
        build('courses.subject', {
          teacherId: '',
          teacherEmail: subject.teacherEmail,
          name: subject.name,
          code: subject.code,
          threshold: 75,
          batchId: subject.batchId,
          semester: subject.semester,
          labGroup: subject.labGroup,
          createdBy: hod.uid,
          createdAt: serverTimestamp(),
        }),
      );
      return 'CREATED';
    }
    const was = current.data();
    if (was.name === subject.name && was.teacherEmail === subject.teacherEmail) {
      return 'UNCHANGED';
    }
    const change = { name: subject.name };
    if (was.teacherEmail !== subject.teacherEmail) {
      change.teacherEmail = subject.teacherEmail;
      change.teacherId = '';
    }
    tx.update(ref, change);
    return 'UPDATED';
  });
}

/** A teacher claims every subject assigned to their address. Resolves to the ids claimed. */
async function claimSubjects(db, teacher) {
  const pending = await getDocs(
    query(
      collection(db, 'courses'),
      where('teacherEmail', '==', teacher.email.toLowerCase()),
      where('teacherId', '==', ''),
    ),
  );
  for (const subject of pending.docs) {
    await updateDoc(subject.ref, { teacherId: teacher.uid });
  }
  return pending.docs.map((d) => d.id).sort();
}

/**
 * A registered student joins the subjects of their batch's current semester
 * that are for the whole batch or their lab group, and moves a membership to
 * the subject's teacher if the HOD reassigned it. Subjects nobody has claimed
 * yet are left for later. Resolves to { joined, moved } course ids.
 */
async function joinSubjects(db, who) {
  const entry = (await getDoc(entryRef(db, who.email))).data();
  const batch = (await getDoc(doc(db, 'batches', entry.cohort))).data();
  const subjects = await getDocs(
    query(
      collection(db, 'courses'),
      where('batchId', '==', entry.cohort),
      where('semester', '==', batch.semester),
    ),
  );
  const mine = await getDocs(
    query(collection(db, 'memberships'), where('studentId', '==', who.uid)),
  );
  const teacherOf = new Map(mine.docs.map((d) => [d.data().courseId, d.data().teacherId]));
  const joined = [];
  const moved = [];
  for (const subject of subjects.docs) {
    const s = subject.data();
    const forMe = s.labGroup === 0 || s.labGroup === (entry.labGroup ?? 0);
    if (!forMe || s.teacherId === '') {
      continue;
    }
    const ref = doc(db, 'memberships', `${subject.id}_${who.uid}`);
    if (!teacherOf.has(subject.id)) {
      await setDoc(
        ref,
        build('memberships.subject', {
          courseId: subject.id,
          teacherId: s.teacherId,
          studentId: who.uid,
          name: who.name,
          email: who.email,
          rollNo: entry.rollNo,
          cohort: entry.cohort,
          joinedAt: serverTimestamp(),
        }),
      );
      joined.push(subject.id);
    } else if (teacherOf.get(subject.id) !== s.teacherId) {
      await updateDoc(ref, { teacherId: s.teacherId });
      moved.push(subject.id);
    }
  }
  return { joined: joined.sort(), moved: moved.sort() };
}

/** The HOD saves a batch's weekly timetable for one semester, replacing the last one. */
function saveTimetable(db, hod, batch, semester, slots) {
  return setDoc(
    doc(db, 'timetables', `${batch}S${semester}`),
    build('timetables', {
      batchId: batch,
      semester,
      slots: slots.map((slot) => build('timetables.slot', slot)),
      updatedBy: hod.uid,
      updatedAt: serverTimestamp(),
    }),
  );
}

/** A room's id: its name in capitals without punctuation, AL-301 is AL301. */
function roomId(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** A teacher saves the room they are standing in, replacing any earlier location. */
function saveRoom(db, teacher, name, geofence) {
  return setDoc(
    doc(db, 'rooms', roomId(name)),
    build('rooms', {
      name,
      geofence: build('sessions.geofence', geofence),
      savedBy: teacher.uid,
      savedAt: serverTimestamp(),
    }),
  );
}

/**
 * A registered student's app at sign-in: binds the account to this phone if it
 * has none, and refuses a phone other than the bound one. Resolves to BOUND,
 * SAME_PHONE or OTHER_PHONE.
 */
async function bindPhone(db, who, deviceId) {
  const profile = doc(db, 'users', who.uid);
  const stored = (await getDoc(profile)).data();
  if (stored.deviceId === deviceId) {
    return 'SAME_PHONE';
  }
  if (stored.deviceId) {
    return 'OTHER_PHONE';
  }
  await updateDoc(profile, { deviceId });
  return 'BOUND';
}

/** The HOD moves a student to a new phone: the bound one is forgotten. */
function releasePhone(db, studentUid) {
  return updateDoc(doc(db, 'users', studentUid), { deviceId: deleteField() });
}

module.exports = {
  bindPhone,
  releasePhone,
  roomId,
  saveRoom,
  subjectId,
  saveSubject,
  claimSubjects,
  joinSubjects,
  saveTimetable,
  markLive,
  correctAttendance,
  setHeadcount,
  markQueued,
  startSession,
  writeToken,
  endSession,
  build,
  utcDay,
  correctionId,
  writeFacultyProfile,
  addStudent,
  register,
  joinCourse,
  correct,
  updateDetails,
  batchId,
  createBatch,
  updateBatch,
  addFaculty,
  reportAlert,
};
