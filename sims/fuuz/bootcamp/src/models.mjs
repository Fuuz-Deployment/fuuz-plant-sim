/*
 * models.mjs: the Bootcamp data models, as DataModel + DataModelVersion.modelDefinition (the shape the platform
 * stores, read from a deployed model in mesIsa88Development on 2026-12-03).
 *
 *   BootcampCourse    one row per course; seeded by bootcampSeed from paths/ (contentVersion tells the landing page to reseed)
 *   BootcampStep      one row per step, id <course>__<step>: Markdown and the HTML rendered from it at build time,
 *                     deep link, screenshot (data URI when shots/ has it), the check id, the Name it exactly rows
 *   BootcampProgress  one row per learner and step, id <userId>__<course>__<step>, so a re-check updates the row
 *   BootcampEvidence  what the learner's flows recorded through bootcampRecord (the checks read it)
 *   BootcampEdiOrder, BootcampEdiOrderLine   the EDI course's order records (its flows upsert them, its checks read them)
 *   BootcampSlide     one row per slide of the theory deck (id s<NN>), seeded by bootcampSlideSeed from slides/ (deckVersion)
 *   BootcampSlideSession  the live session (one row, id live): presenter and current slide, for Follow trainer
 *
 * To confirm on the tenant: the JSON field type name ("JSON" here) and that the package installer creates and deploys
 * models from DataModel + DataModelVersion selections.
 */
import fs from 'node:fs';
import { readConfig } from '../../gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = readConfig(path.join(HERE, '..', 'config.json'));

const fld = (name, type, extra = {}) => ({ name, type, metadata: extra });
const lowerFirst = s => s[0].toLowerCase() + s.slice(1);

const SPECS = [
  { name: cfg.models.course, type: 'setup', label: 'title', description: 'Bootcamp 301 course (seeded from sims/fuuz/bootcamp/paths by bootcampSeed).',
    fields: [fld('id', 'ID!', { unique: true }), fld('number', 'Int!'), fld('title', 'String!'), fld('summary', 'String'), fld('minutes', 'Int'), fld('folder', 'String'),
      fld('sims', 'JSON'), fld('packages', 'JSON'), fld('prereqs', 'JSON'), fld('stepCount', 'Int'), fld('contentVersion', 'String')],
    indices: [['number', false]] },
  { name: cfg.models.step, type: 'setup', label: 'title', description: 'Bootcamp 301 course step: the walkthrough text, deep link, screenshot, names to use and the check.',
    fields: [fld('id', 'ID!', { unique: true }), fld('courseId', 'String!'), fld('key', 'String!'), fld('number', 'Int!'), fld('title', 'String!'), fld('minutes', 'Int'),
      fld('page', 'String'), fld('deepLink', 'String'), fld('routeConfirmed', 'Boolean'), fld('screenshot', 'String'), fld('image', 'String'), fld('shot', 'JSON'),
      fld('checkId', 'String'), fld('checkKind', 'String'), fld('actions', 'JSON'), fld('nameIt', 'JSON'), fld('markdown', 'String'), fld('html', 'String')],
    indices: [['courseId', false]] },
  { name: cfg.models.progress, type: 'transactional', label: 'id', description: 'Bootcamp 301 progress: one row per learner and step (id <userId>__<course>__<step>), the last check result.',
    fields: [fld('id', 'ID!', { unique: true }), fld('userId', 'String!'), fld('courseId', 'String!'), fld('stepId', 'String!'), fld('checkId', 'String'),
      fld('status', 'String!'), fld('detail', 'JSON'), fld('checkedAt', 'DateTime')],
    indices: [['userId', false]] },
  { name: cfg.models.evidence, type: 'transactional', label: 'id', description: 'Bootcamp 301 evidence: what a learner flow recorded through bootcampRecord (course, kind, data), read by the checks.',
    fields: [fld('id', 'ID!', { unique: true }), fld('course', 'String!'), fld('kind', 'String!'), fld('key', 'String'), fld('ok', 'Boolean'), fld('data', 'JSON'),
      fld('sourceTime', 'DateTime'), fld('receivedAt', 'DateTime!')],
    indices: [['receivedAt', false], ['course', false]] },
  /* the EDI course's "Fuuz schema": what a purchase order (X12 850 or EDIFACT ORDERS) becomes. Upsert is on so a file
     sent twice updates the same order (id <standard>_<partner>_<PO number>) instead of failing or duplicating it. */
  { name: cfg.models.ediOrder, type: 'transactional', label: 'poNumber', upsert: true, description: 'Bootcamp 301 EDI course: a customer purchase order received by EDI (X12 850 or EDIFACT ORDERS), with the envelope it came in and the acknowledgement sent back.',
    fields: [fld('id', 'ID!', { unique: true }), fld('standard', 'String!'), fld('partnerId', 'String!'), fld('poNumber', 'String!'), fld('orderDate', 'String'),
      fld('requestedDate', 'String'), fld('shipTo', 'String'), fld('lineCount', 'Int'), fld('totalAmount', 'Float'), fld('senderId', 'String'), fld('receiverId', 'String'),
      fld('interchangeControl', 'String'), fld('groupControl', 'String'), fld('messageControl', 'String'), fld('messageType', 'String'), fld('status', 'String'),
      fld('ack', 'String'), fld('ackSentAt', 'DateTime'), fld('receivedAt', 'DateTime')],
    indices: [['poNumber', false], ['receivedAt', false]] },
  { name: cfg.models.ediOrderLine, type: 'transactional', label: 'partNumber', upsert: true, description: 'Bootcamp 301 EDI course: one line of a BootcampEdiOrder (id <order id>_<line number>).',
    fields: [fld('id', 'ID!', { unique: true }), fld('orderId', 'String!'), fld('lineNo', 'Int!'), fld('partNumber', 'String'), fld('description', 'String'),
      fld('quantity', 'Float'), fld('uom', 'String'), fld('unitPrice', 'Float'), fld('amount', 'Float')],
    indices: [['orderId', false]] },
  /* the Slides screen: the deck (seeded by bootcampSlideSeed from slides/, built by deck/) and the live session */
  { name: cfg.models.slide, type: 'setup', label: 'title', description: 'Bootcamp 301 slide: one slide of the theory deck (image, section, narration and trainer cues), seeded by bootcampSlideSeed from sims/fuuz/bootcamp/slides.',
    fields: [fld('id', 'ID!', { unique: true }), fld('number', 'Int!'), fld('sectionId', 'String'), fld('sectionNumber', 'Int'), fld('sectionTitle', 'String'),
      fld('kind', 'String'), fld('title', 'String!'), fld('notes', 'String'), fld('trainer', 'String'), fld('image', 'String'), fld('source', 'String'), fld('deckVersion', 'String')],
    indices: [['number', false]] },
  { name: cfg.models.slideSession, type: 'transactional', label: 'id', description: 'Bootcamp 301 live slide session: who presents and which slide is showing. Learners who follow the trainer read it every few seconds.',
    fields: [fld('id', 'ID!', { unique: true }), fld('presenterId', 'String'), fld('slide', 'Int'), fld('active', 'Boolean'), fld('startedAt', 'DateTime'), fld('updatedAt', 'DateTime')],
    indices: [['updatedAt', false]] }
];

export const MODELS = SPECS.map(s => {
  const id = lowerFirst(s.name);
  return {
    dataModel: { id, name: s.name, description: s.description, dataModelKindId: 'reference', dataModelTypeId: s.type, moduleId: cfg.module },
    version: { number: '1', description: `${cfg.package.version}: ${s.description}`, dataModelTypeId: s.type, modelDefinition: {
      name: s.name, description: s.description, kind: 'Reference', fields: s.fields,
      metadata: { mfgx: { module: { id: cfg.module, group: { id: cfg.moduleGroup.id } }, exposed: true, labelField: s.label,
        mutations: { create: true, update: true, del: true, ...(s.upsert ? { upsert: true } : {}) },
        indices: s.indices.map(([f, unique]) => ({ name: `${id}${f[0].toUpperCase()}${f.slice(1)}`, fields: [f], unique })) },
        mongo: { collection: id }, graphql: { type: 'Object' } } } }
  };
});
