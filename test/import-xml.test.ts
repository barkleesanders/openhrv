import { describe, expect, it } from "vitest";
import { parseExportXml } from "../src/import";

const rec = (type: string, unit: string, value: string, start = "2026-11-03 07:00:00 -0800") =>
  `<Record type="HKQuantityTypeIdentifier${type}" sourceName="Watch" unit="${unit}" value="${value}" startDate="${start}" endDate="${start}"/>`;

const doc = (...records: string[]) => `<?xml version="1.0"?><HealthData>${records.join("\n")}</HealthData>`;

describe("parseExportXml: oxygen saturation", () => {
  it("stores a fraction as percent (0.97 -> 97)", () => {
    const [s] = parseExportXml(doc(rec("OxygenSaturation", "%", "0.97")));
    expect(s).toMatchObject({ type: "spo2", value: 97, unit: "%" });
  });

  it("converts the full fraction range without float noise", () => {
    const s = parseExportXml(doc(rec("OxygenSaturation", "%", "1"), rec("OxygenSaturation", "%", "0.955"), rec("OxygenSaturation", "%", "0.89")));
    expect(s.map((x) => x.value)).toEqual([100, 95.5, 89]);
  });

  it("leaves values already above 1 alone", () => {
    const [s] = parseExportXml(doc(rec("OxygenSaturation", "%", "98")));
    expect(s).toMatchObject({ type: "spo2", value: 98, unit: "%" });
  });

  it("keeps external_id built from the raw value so old rows still dedupe", () => {
    const [s] = parseExportXml(doc(rec("OxygenSaturation", "%", "0.97")));
    expect(s.external_id).toBe("HKQuantityTypeIdentifierOxygenSaturation:2026-11-03 07:00:00 -0800:0.97");
  });

  it("keeps a missing value as null", () => {
    const [s] = parseExportXml(doc(`<Record type="HKQuantityTypeIdentifierOxygenSaturation" unit="%" startDate="2026-11-03 07:00:00 -0800"/>`));
    expect(s.value).toBeNull();
  });
});

describe("parseExportXml: canonical type names", () => {
  it("maps basal energy and walking/running distance onto the names charts read", () => {
    const s = parseExportXml(doc(rec("BasalEnergyBurned", "kcal", "1.5"), rec("DistanceWalkingRunning", "m", "420")));
    expect(s[0]).toMatchObject({ type: "basal_energy", value: 1.5, unit: "kcal" });
    expect(s[1]).toMatchObject({ type: "distance_walking_running", value: 420, unit: "m" });
    expect(s.map((x) => x.type)).not.toContain("basalenergyburned");
    expect(s.map((x) => x.type)).not.toContain("distancewalkingrunning");
  });

  it("still lower-cases unknown types as before", () => {
    const [s] = parseExportXml(doc(rec("FlightsClimbed", "count", "3")));
    expect(s.type).toBe("flightsclimbed");
  });
});

describe("parseExportXml: distance units", () => {
  it("converts km to metres", () => {
    const [s] = parseExportXml(doc(rec("DistanceWalkingRunning", "km", "0.42")));
    expect(s).toMatchObject({ type: "distance_walking_running", value: 420, unit: "m" });
  });

  it("converts mi to metres", () => {
    const [s] = parseExportXml(doc(rec("DistanceWalkingRunning", "mi", "1")));
    expect(s).toMatchObject({ type: "distance_walking_running", value: 1609.344, unit: "m" });
  });

  it("keeps external_id with the raw km value", () => {
    const [s] = parseExportXml(doc(rec("DistanceWalkingRunning", "km", "0.42")));
    expect(s.external_id).toBe("HKQuantityTypeIdentifierDistanceWalkingRunning:2026-11-03 07:00:00 -0800:0.42");
  });

  it("does not convert other types that use km", () => {
    const [s] = parseExportXml(doc(rec("DistanceCycling", "km", "2")));
    expect(s).toMatchObject({ type: "distancecycling", value: 2, unit: "km" });
  });
});
