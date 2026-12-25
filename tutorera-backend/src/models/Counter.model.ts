import mongoose, { Schema, Document, Types } from "mongoose";

export interface ICounter {
  _id: string;
  seq: number;
}

const counterSchema = new Schema({
  _id: { type: String, required: true },
  seq: { type: Number, required: true, default: 0 },
});

type CounterDoc = ICounter & Omit<Document, "_id"> & { _id: string };

export default mongoose.model<CounterDoc>("Counter", counterSchema);
