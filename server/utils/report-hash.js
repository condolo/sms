/* ============================================================
   The SHA-256 integrity hash of a published report card.
   Moved out of routes/report-cards.js (v5.307.0) so the stream move can
   re-seal a report it files under a new class with the SAME function that
   GET /report-cards/verify/:reportId checks with. Do not change the field
   list or order: it would break every report already published.
   ============================================================ */
'use strict';

const crypto = require('crypto');

function hashSnapshot(snap) {
  const payload = snap.layoutKey === 'kindergarten'
    ? JSON.stringify({
        studentId:     snap.studentId,
        studentName:   snap.studentName,
        admissionNo:   snap.admissionNo,
        classId:       snap.classId,
        termNumber:    snap.termNumber,
        academicYear:  snap.academicYear,
        kgSubjects:    snap.kgSubjects,
        overallAvgPct: snap.overallAvgPct,
        overallGrade:  snap.overallGrade,
        overallBandOnly:  snap.overallBandOnly,
        overallBandLabel: snap.overallBandLabel,
        publishedAt:   snap.publishedAt,
      })
    : JSON.stringify({
        studentId:   snap.studentId,
        studentName: snap.studentName,
        admissionNo: snap.admissionNo,
        classId:     snap.classId,
        termNumber:  snap.termNumber,
        academicYear: snap.academicYear,
        subjects:    snap.subjects,
        totalScore:  snap.totalScore,
        averageScore: snap.averageScore,
        gpa:         snap.gpa,
        rankings:    snap.rankings,
        publishedAt: snap.publishedAt,
      });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

module.exports = { hashSnapshot };
