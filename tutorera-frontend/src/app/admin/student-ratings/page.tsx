"use client";
import FeedbackModeration from "@/components/admin/FeedbackModeration";

export default function StudentRatingsPage() {
  return (
    <FeedbackModeration
      kind="student"
      title="Student Ratings"
      description="Ratings tutors give their students after completed sessions."
    />
  );
}
