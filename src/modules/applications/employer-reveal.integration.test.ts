import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CandidateDto } from "@intgetion/candidates";
import { getDb } from "@intgetion/kit";
import {
  applyToJob,
  expressInterest,
  getOwnApplication,
  listEmployerApplications,
  openApplication,
  patchApplicationStatus,
  readApplicationContacts,
  setApplicationsPorts,
  withdrawOwnApplication,
  type AuditEntry,
  type MemberRole,
} from "./service";

/*
 * Cases ported from the platform's employer and reveal integration tests:
 * pagination and counts, idempotent auto-view, role checks, atomic and
 * idempotent reveal, contacts closed after a decision, concurrent reveal.
 */

const employerId = randomUUID();
const memberId = randomUUID();
const strangerId = randomUUID();
const candidateId = randomUUID();
const otherCandidateId = randomUUID();
const userIds = [employerId, memberId, strangerId, candidateId, otherCandidateId];
const companyId = randomUUID();
const pipelineJobId = randomUUID();
const revealJobIds = [randomUUID(), randomUUID(), randomUUID()];
const contactEmail = `ada-${candidateId.slice(0, 8)}@example.com`;
const audits: AuditEntry[] = [];

const profile = (id: string): CandidateDto =>
  ({
    id,
    fullName: "Ada Lovelace",
    headline: "Engineer",
    desiredTitles: ["Backend engineer"],
    country: "DE",
    city: "Berlin",
    timezone: "Europe/Berlin",
    workHoursStart: "09:00",
    workHoursEnd: "18:00",
    workDays: [1, 2, 3, 4, 5],
    workFormats: ["remote"],
    employmentTypes: ["full_time"],
    experienceYears: 5,
    availabilityDate: null,
    salaryMin: { amountMinor: "10000", currency: "EUR", period: "year", basis: "gross" },
    salaryMax: null,
    minOverlapHours: 3,
    summary: null,
    isHidden: false,
    jobSearchStatus: "active",
    completeness: 100,
    missing: [],
    skills: [1, 2, 3, 4, 5].map((n) => ({ skillId: `s${n}`, slug: `s${n}`, level: "advanced" })),
    experience: [],
    languages: [{ lang: "en", level: "C1" }],
    preferences: { categories: [], sectors: [], seniority: null, companySizes: [], notes: null },
    unrecognizedSkills: [],
  }) as unknown as CandidateDto;

setApplicationsPorts({
  getOwnCandidate: async (id) => (id === candidateId || id === otherCandidateId ? profile(id) : null),
  findContactEmail: async (id) =>
    id === candidateId ? contactEmail : id === otherCandidateId ? "grace@example.com" : null,
  getOwnContacts: async (id) =>
    id === candidateId
      ? { email: contactEmail, phone: null, telegram: null, linkedinUrl: null, websiteUrl: null, extra: {} }
      : null,
  findMemberRole: async (company, user) => {
    const rows = await getDb().execute<{ role: MemberRole }>(
      sql`select role from public.company_members where company_id = ${company} and user_id = ${user}`,
    );
    return rows[0]?.role ?? null;
  },
  listMemberUserIds: async (company, roles) => {
    const rows = await getDb().execute<{ user_id: string; role: MemberRole }>(
      sql`select user_id, role from public.company_members where company_id = ${company}`,
    );
    return rows.filter((row) => !roles || roles.includes(row.role)).map((row) => row.user_id);
  },
  notify: async () => {},
  recordAudit: async (entry) => {
    audits.push(entry);
  },
  rateLimit: async () => {},
});

const description = "Build and maintain reliable backend services with a collaborative remote team.";

async function countReveals(applicationId: string) {
  const rows = await getDb().execute<{ n: number }>(
    sql`select count(*)::int as n from public.application_reveals where application_id = ${applicationId}`,
  );
  return Number(rows[0]?.n ?? 0);
}

const countReads = (applicationId: string) =>
  audits.filter((entry) => entry.action === "contacts.read" && entry.entityId === applicationId).length;

beforeAll(async () => {
  const db = getDb();
  for (const id of userIds) {
    await db.execute(sql`insert into public.users (id, auth_uid) values (${id}, ${randomUUID()})`);
  }
  await db.execute(
    sql`insert into public.candidate_profiles (user_id) values (${candidateId}), (${otherCandidateId})`,
  );
  await db.execute(sql`
    insert into public.companies (id, name, slug, status)
    values (${companyId}, 'Pipeline Integration Co', ${`pipe-${companyId.slice(0, 8)}`}, 'verified')
  `);
  await db.execute(sql`
    insert into public.company_members (company_id, user_id, role)
    values (${companyId}, ${employerId}, 'owner'), (${companyId}, ${memberId}, 'member')
  `);
  const jobs: [string, string][] = [
    [pipelineJobId, "Pipeline integration role"],
    ...revealJobIds.map((id, index): [string, string] => [id, `Reveal role ${index}`]),
  ];
  for (const [id, title] of jobs) {
    await db.execute(sql`
      insert into public.jobs (id, company_id, created_by, title, description, category, employment_type, work_format, application_method, status, published_at)
      values (${id}, ${companyId}, ${employerId}, ${title}, ${description}, 'engineering', 'full_time', 'remote', 'internal', 'published', now())
    `);
  }
});

afterAll(async () => {
  const db = getDb();
  await db.execute(sql`delete from public.companies where id = ${companyId}`);
  await db.execute(
    sql`delete from public.users where id in (${sql.join(
      userIds.map((id) => sql`${id}`),
      sql`, `,
    )})`,
  );
});

describe("employer application pipeline", () => {
  it("lists only the company's applications, pages with counts, auto-views once and enforces roles", async () => {
    const first = await applyToJob(candidateId, { jobId: pipelineJobId, coverNote: "Hello" });
    const second = await applyToJob(otherCandidateId, { jobId: pipelineJobId, coverNote: null });

    await expect(listEmployerApplications(strangerId, { jobId: pipelineJobId })).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });

    const page = await listEmployerApplications(memberId, { jobId: pipelineJobId, limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    expect(page.items[0]).not.toHaveProperty("contacts");
    expect(page.jobTitle).toBe("Pipeline integration role");
    expect(page.counts).toMatchObject({ all: 2, applied: 2, viewed: 0 });

    const appliedPage = await listEmployerApplications(memberId, {
      jobId: pipelineJobId,
      status: "applied",
      limit: 1,
    });
    expect(appliedPage.items).toHaveLength(1);
    expect(appliedPage.items[0]?.status).toBe("applied");
    expect(appliedPage.counts.applied).toBe(2);
    expect(appliedPage.nextCursor).toBeTruthy();
    const appliedRest = await listEmployerApplications(memberId, {
      jobId: pipelineJobId,
      status: "applied",
      cursor: appliedPage.nextCursor ?? undefined,
      limit: 1,
    });
    expect(appliedRest.items).toHaveLength(1);
    expect(appliedRest.items[0]?.status).toBe("applied");
    expect(appliedRest.nextCursor).toBeNull();

    const rest = await listEmployerApplications(memberId, {
      jobId: pipelineJobId,
      cursor: page.nextCursor ?? undefined,
      limit: 1,
    });
    expect(rest.items).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
    expect([page.items[0]?.id, rest.items[0]?.id].sort()).toEqual([first.id, second.id].sort());

    const opened = await openApplication(memberId, first.id);
    expect(opened.status).toBe("viewed");
    expect(opened).not.toHaveProperty("contacts");
    const viewedPage = await listEmployerApplications(memberId, { jobId: pipelineJobId, status: "viewed" });
    expect(viewedPage.items.map((item) => item.id)).toEqual([first.id]);
    expect(viewedPage.counts).toMatchObject({ all: 2, applied: 1, viewed: 1 });
    expect((await openApplication(employerId, first.id)).status).toBe("viewed");
    const viewed = await getDb().execute<{ n: number }>(sql`
      select count(*)::int as n from public.application_status_history
      where application_id = ${first.id} and to_status = 'viewed'
    `);
    expect(Number(viewed[0]?.n ?? 0)).toBe(1);

    await expect(patchApplicationStatus(employerId, first.id, "shortlisted")).rejects.toMatchObject({
      status: 422,
      code: "EXPRESS_INTEREST_REQUIRED",
    });
    await expect(patchApplicationStatus(memberId, first.id, "rejected")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    await expect(openApplication(strangerId, first.id)).rejects.toMatchObject({ status: 404 });

    await getDb().execute(sql`update public.applications set status = 'shortlisted' where id = ${first.id}`);
    expect((await patchApplicationStatus(employerId, first.id, "interview")).status).toBe("interview");
    expect((await patchApplicationStatus(employerId, first.id, "offer")).status).toBe("offer");
    expect((await patchApplicationStatus(employerId, first.id, "hired")).status).toBe("hired");
    expect((await patchApplicationStatus(employerId, second.id, "rejected")).status).toBe("rejected");
  });
});

describe("express interest and contact reveal", () => {
  it("reveals atomically, stays idempotent, and closes contacts after a decision", async () => {
    const first = await applyToJob(candidateId, { jobId: revealJobIds[0]!, coverNote: null });
    await expect(expressInterest(strangerId, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(expressInterest(memberId, first.id)).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(readApplicationContacts(employerId, first.id)).rejects.toMatchObject({ status: 404 });

    await expect(
      expressInterest(employerId, first.id, {
        beforeReveal: async () => {
          throw new Error("reveal insert failed");
        },
      }),
    ).rejects.toThrow("reveal insert failed");
    expect((await getOwnApplication(candidateId, first.id)).status).toBe("applied");
    expect(await countReveals(first.id)).toBe(0);

    const revealed = await expressInterest(employerId, first.id);
    expect(revealed.status).toBe("shortlisted");
    expect(revealed).not.toHaveProperty("contacts");
    expect(await countReveals(first.id)).toBe(1);
    expect((await expressInterest(employerId, first.id)).status).toBe("shortlisted");
    expect(await countReveals(first.id)).toBe(1);

    const contacts = await readApplicationContacts(employerId, first.id);
    expect(contacts.email).toBe(contactEmail);
    expect(countReads(first.id)).toBe(1);
    await readApplicationContacts(employerId, first.id);
    expect(countReads(first.id)).toBe(2);
    await expect(readApplicationContacts(strangerId, first.id)).rejects.toMatchObject({ status: 404 });

    expect((await patchApplicationStatus(employerId, first.id, "rejected")).status).toBe("rejected");
    await expect(readApplicationContacts(employerId, first.id)).rejects.toMatchObject({ status: 404 });
    expect(await countReveals(first.id)).toBe(1);

    const second = await applyToJob(candidateId, { jobId: revealJobIds[1]!, coverNote: null });
    await expressInterest(employerId, second.id);
    await withdrawOwnApplication(candidateId, second.id);
    await expect(readApplicationContacts(employerId, second.id)).rejects.toMatchObject({ status: 404 });
    expect(await countReveals(second.id)).toBe(1);

    const third = await applyToJob(candidateId, { jobId: revealJobIds[2]!, coverNote: null });
    const raced = await Promise.all([expressInterest(employerId, third.id), expressInterest(employerId, third.id)]);
    expect(raced.map((row) => row.status)).toEqual(["shortlisted", "shortlisted"]);
    expect(await countReveals(third.id)).toBe(1);
  });
});
