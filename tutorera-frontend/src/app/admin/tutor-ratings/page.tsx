"use client";
import FeedbackModeration from "@/components/admin/FeedbackModeration";

export default function TutorRatingsPage() {
  return (
    <FeedbackModeration
      kind="tutor"
      title="Tutor Reviews"
      description="Reviews written by students, parents and learners about their tutors after completed sessions."
    />
  );
}
