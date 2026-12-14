import { S3Client } from "@aws-sdk/client-s3";

/**
 * Set when testing against a local copy of AWS. The AWS SDK and Pulumi both read
 * it themselves, but such servers can't give each bucket its own host name.
 */
export const customEndpoint = Boolean(process.env.AWS_ENDPOINT_URL);

export const s3Client = (region: string) => new S3Client({ region, forcePathStyle: customEndpoint });
