import {
  ACMClient,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  RequestCertificateCommand,
} from "@aws-sdk/client-acm";
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { z } from "zod";

/** CloudFront only accepts certificates from this region. */
const acm = () => new ACMClient({ region: "us-east-1" });

const domainsSchema = z.object({
  /** Names the live site answers to. */
  names: z.array(z.string()),
  /** Covers every live name. Missing when there are none. */
  certificate: z.string().optional(),
  /** A requested certificate that isn't in use yet. */
  pending: z.object({ names: z.array(z.string()), certificate: z.string() }).optional(),
});
export type Domains = z.infer<typeof domainsSchema>;

export interface DnsRecord {
  type: "CNAME";
  name: string;
  value: string;
}

const parameter = (app: string) => `/dply/${app}/production/domains`;
const isMissing = (error: unknown) =>
  error instanceof Error && ["ParameterNotFound", "ResourceNotFoundException"].includes(error.name);

export async function readDomains(app: string, region: string): Promise<Domains> {
  try {
    const found = await new SSMClient({ region }).send(new GetParameterCommand({ Name: parameter(app) }));
    return domainsSchema.parse(JSON.parse(found.Parameter!.Value!));
  } catch (error) {
    if (isMissing(error)) return { names: [] };
    throw error;
  }
}

export async function saveDomains(app: string, region: string, domains: Domains): Promise<void> {
  const client = new SSMClient({ region });
  if (domains.names.length === 0 && !domains.pending) {
    await client.send(new DeleteParameterCommand({ Name: parameter(app) })).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    return;
  }
  await client.send(
    new PutParameterCommand({ Name: parameter(app), Value: JSON.stringify(domains), Type: "String", Overwrite: true }),
  );
}

export async function requestCertificate(app: string, names: string[]): Promise<string> {
  const result = await acm().send(
    new RequestCertificateCommand({
      DomainName: names[0],
      SubjectAlternativeNames: names,
      ValidationMethod: "DNS",
      Tags: [{ Key: "dply:app", Value: app }],
    }),
  );
  return result.CertificateArn!;
}

export interface CertificateStatus {
  state: "waiting" | "issued" | "failed";
  reason?: string;
  /** Records that prove the user owns names AWS hasn't checked yet. */
  records: DnsRecord[];
}

export async function checkCertificate(arn: string): Promise<CertificateStatus> {
  const { Certificate } = await acm().send(new DescribeCertificateCommand({ CertificateArn: arn }));
  const state =
    Certificate!.Status === "ISSUED" ? "issued" : Certificate!.Status === "PENDING_VALIDATION" ? "waiting" : "failed";
  const records = (Certificate!.DomainValidationOptions ?? []).flatMap(({ ResourceRecord, ValidationStatus }) =>
    ResourceRecord && ValidationStatus !== "SUCCESS"
      ? [{ type: "CNAME" as const, name: ResourceRecord.Name!, value: ResourceRecord.Value! }]
      : [],
  );
  // A name and its www form can share one record.
  return {
    state,
    reason: Certificate!.FailureReason,
    records: [...new Map(records.map((record) => [record.name, record])).values()],
  };
}

/** AWS fills in the records a few seconds after a request. */
export async function waitForRecords(arn: string, names: number): Promise<CertificateStatus> {
  for (let attempt = 0; ; attempt++) {
    const status = await checkCertificate(arn);
    if (status.state !== "waiting" || status.records.length >= names || attempt === 15) return status;
    await new Promise((done) => setTimeout(done, 2000));
  }
}

/** Returns false if CloudFront hasn't let go of it yet. */
export async function deleteCertificate(arn: string): Promise<boolean> {
  try {
    await acm().send(new DeleteCertificateCommand({ CertificateArn: arn }));
    return true;
  } catch (error) {
    if (isMissing(error)) return true;
    if (error instanceof Error && error.name === "ResourceInUseException") return false;
    throw error;
  }
}
