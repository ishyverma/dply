/** AWS's public price list. Needs no AWS account, and nothing about the user is sent. */
const HOST = "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws";

/** US dollars for one unit, before any free allowance. */
export interface Prices {
  serverRequest: number;
  serverGbSecond: number;
  storageGbMonth: number;
  storageRead: number;
  tableRead: number;
  queueRequest: number;
  logGb: number;
  trafficGb: number;
  cdnRequest: number;
  cdnFunction: number;
}

interface PriceList {
  products: Record<string, { attributes: { usagetype?: string } }>;
  terms: {
    OnDemand: Record<
      string,
      Record<string, { priceDimensions: Record<string, { beginRange?: string; pricePerUnit: { USD?: string } }> }>
    >;
  };
}

/**
 * Finds the first paid price for a usage type. AWS puts a region code in front
 * of most names, such as EU- or APS3-. "IA-" and "Global-" mean other products.
 */
export function findPrice(list: PriceList, usageType: string): number {
  const name = new RegExp(`^(?:(?!IA-|Global-)[A-Z]+\\d*-)?${usageType}$`);
  const prices = Object.entries(list.products)
    .filter(([, product]) => name.test(product.attributes.usagetype ?? ""))
    .map(([sku]) => {
      const tiers = Object.values(list.terms.OnDemand[sku] ?? {})
        .flatMap((term) => Object.values(term.priceDimensions))
        .sort((a, b) => Number(a.beginRange ?? 0) - Number(b.beginRange ?? 0))
        .map((tier) => Number(tier.pricePerUnit.USD));
      return tiers.find((price) => price > 0);
    })
    .filter((price) => price !== undefined);
  if (prices.length === 0) throw new Error(`AWS's price list has no entry for ${usageType}`);
  return Math.max(...prices);
}

export async function fetchPrices(region: string): Promise<Prices> {
  const load = async (service: string, area = region): Promise<PriceList> => {
    const response = await fetch(`${HOST}/${service}/current/${area}/index.json`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`AWS's price list answered ${response.status} for ${service}`);
    return (await response.json()) as PriceList;
  };
  const [lambda, s3, dynamo, sqs, logs, cdn] = await Promise.all([
    load("AWSLambda"),
    load("AmazonS3"),
    load("AmazonDynamoDB"),
    load("AWSQueueService"),
    load("AmazonCloudWatch"),
    load("AmazonCloudFront", "aws-other"),
  ]);
  return {
    serverRequest: findPrice(lambda, "Request-ARM"),
    serverGbSecond: findPrice(lambda, "Lambda-GB-Second-ARM"),
    storageGbMonth: findPrice(s3, "TimedStorage-ByteHrs"),
    storageRead: findPrice(s3, "Requests-Tier2"),
    tableRead: findPrice(dynamo, "ReadRequestUnits"),
    queueRequest: findPrice(sqs, "Requests-FIFO-(?:RBP|Tier1)"),
    logGb: findPrice(logs, "DataProcessing-Bytes"),
    // The distribution only uses North American and European locations.
    trafficGb: Math.max(findPrice(cdn, "US-DataTransfer-Out-Bytes"), findPrice(cdn, "EU-DataTransfer-Out-Bytes")),
    cdnRequest: Math.max(findPrice(cdn, "US-Requests-Tier2-HTTPS"), findPrice(cdn, "EU-Requests-Tier2-HTTPS")),
    cdnFunction: findPrice(cdn, "Executions-CloudFrontFunctions"),
  };
}
