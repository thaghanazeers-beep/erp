const mongoose = require('mongoose');

const propertyDefinitionSchema = new mongoose.Schema({
  id: String,
  name: String,
  type: { type: String, enum: ['text', 'number', 'date', 'select', 'multiSelect', 'checkbox', 'url', 'email', 'phone'] },
  options: [String],
});

const customPropertySchema = new mongoose.Schema({
  definitionId: String,
  value: mongoose.Schema.Types.Mixed,
});

const attachmentSchema = new mongoose.Schema({
  id: String,
  name: String,
  path: String,
  sizeBytes: Number,
  addedAt: Date,
  notionBlockId: String, // set on Notion-imported files, so re-imports skip them
  notionMirrored: Boolean, // uploaded in Mayvel and copied to the Notion page (we own that block)
});

// Discussion thread on a task. Reactions are emoji -> the user names who reacted.
const commentSchema = new mongoose.Schema({
  id:        String,
  author:    String,
  text:      String,
  createdAt: { type: Date, default: Date.now },
  reactions: [{ emoji: String, users: [String] }],
});

const taskSchema = new mongoose.Schema({
  id:             { type: String, required: true, unique: true },
  notionId:       { type: String },
  title:          { type: String, required: true },
  description:    { type: String, default: '' },
  status:         { type: String, default: 'Not Yet Started' },
  priority:       { type: String, default: '' },
  assignee:       { type: String, default: '' },
  dueDate:        { type: Date },
  startDate:      { type: Date },
  createdDate:    { type: Date, default: Date.now },
  customProperties: [customPropertySchema],
  attachments:    [attachmentSchema],
  parentId:       { type: String },
  projectId:      { type: String },
  pageId:         { type: String }, // Links to the parent Page database
  sprintId:       { type: String },
  notionProjectId:{ type: String },
  notionSprintId: { type: String },
  estimatedHours: { type: Number, default: 0 },
  actualHours:    { type: Number, default: 0 },
  // Manual progress (0–100) set with the slider; null = calculated automatically
  // (subtasks done → actual/estimated hours → status).
  progress:       { type: Number, min: 0, max: 100, default: null },
  taskType:       { type: [String], default: [] }, // doubles as the task's tags
  comments:       [commentSchema],
  updatedBy:      { type: String },
  completedAt:    { type: Date },   // stamped when status becomes Completed (drives on-time KPIs)
  notionLastEdited:     { type: Date }, // Notion page last_edited_time at last sync
  notionFilesScannedAt: { type: Date }, // when the page's blocks were last scanned for attachments
  teamspaceId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Teamspace' },
  // child tasks are fetched by finding tasks with `parentId` === this task's id
});

// Indexes for the hot filter/sort paths on GET /api/tasks
taskSchema.index({ status: 1 });
taskSchema.index({ assignee: 1 });
taskSchema.index({ projectId: 1 });
taskSchema.index({ sprintId: 1 });
taskSchema.index({ pageId: 1 });
taskSchema.index({ parentId: 1 });
taskSchema.index({ teamspaceId: 1 });
taskSchema.index({ createdDate: -1 });

module.exports = {
  Task: mongoose.model('Task', taskSchema),
  PropertyDefinition: mongoose.model('PropertyDefinition', propertyDefinitionSchema)
};
