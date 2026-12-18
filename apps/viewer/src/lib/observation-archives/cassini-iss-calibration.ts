import type { ObservationImageCamera } from '@cosmolabe/core';

// USGS ISIS instrument addenda IssNAAddendum005.ti and IssWAAddendum005.ti.
// Focal lengths are in mm. Filter keys are in wheel order.
const calibration = {
  ISSNA: {
    source: 'USGS ISIS IssNAAddendum005.ti', radialPerMmSquared: 8e-06,
    defaultFocalMm: 2003.44,
    focalMm: {
      BL1_CL2: 2002.79, CL1_CL2: 2002.88, CL1_GRN: 2002.75, CL1_IR1: 2002.74,
      RED_CL2: 2002.69, CL1_IR3: 2002.65, CL1_BL2: 2002.37, CL1_CB1: 2002.66,
      CL1_CB2: 2002.66, CL1_CB3: 2002.68, CL1_MT1: 2002.88, CL1_MT2: 2002.91,
      CL1_MT3: 2002.87, CL1_UV3: 2003.09, HAL_CL2: 2002.94, IR2_CL2: 2002.71,
      IR2_IR1: 2002.56, IR2_IR3: 2002.55, IR4_CL2: 2002.89, IR4_IR3: 2002.81,
      IRP0_CB2: 2002.48, IRP0_CB3: 2002.74, IRP0_IR1: 2002.60, IRP0_IR3: 2002.48,
      IRP0_MT2: 2002.72, IRP0_MT3: 2002.72, P0_BL2: 2002.19, P0_CB1: 2002.30,
      P0_GRN: 2002.38, P0_IR1: 2002.35, P0_MT1: 2002.40, P0_UV3: 2002.71,
      P120_BL2: 2002.11, P120_CB1: 2002.28, P120_GRN: 2002.38, P120_IR1: 2002.39,
      P120_MT1: 2002.54, P120_UV3: 2002.71, P60_BL2: 2002.13, P60_CB1: 2002.18,
      P60_GRN: 2002.28, P60_IR1: 2002.36, P60_MT1: 2002.34, P60_UV3: 2002.51,
      RED_GRN: 2002.61, RED_IR1: 2002.48, UV1_CL2: 2003.03, UV2_CL2: 2002.91,
      UV2_UV3: 2002.90,
    },
  },
  ISSWA: {
    source: 'USGS ISIS IssWAAddendum005.ti', radialPerMmSquared: 6.2e-05,
    defaultFocalMm: undefined,
    focalMm: {
      CB2_CL2: 200.85, CB2_IRP90: 200.83, CB2_IRP0: 200.82, CB3_CL2: 201.22,
      CB3_IRP90: 201.12, CB3_IRP0: 201.11, CL1_BL1: 200.86, CL1_CL2: 200.77,
      CL1_GRN: 200.71, CL1_HAL: 200.74, CL1_IR1: 200.80, CL1_RED: 200.74,
      CL1_VIO: 201.09, IR2_CL2: 200.97, IR2_IR: 200.95, IR2_IRP90: 200.95,
      IR3_CL2: 201.04, IR3_IRP90: 201.03, IR3_IRP0: 201.04, IR4_CL2: 201.22,
      IR4_IRP90: 201.16, IR4_IRP0: 201.15, MT2_CL2: 200.82, MT2_IRP0: 200.81,
      MT2_IRP90: 200.82, MT3_CL2: 201.04, MT3_IRP0: 201.06, MT3_IRP90: 201.07,
    },
  },
};

type IssCamera = keyof typeof calibration;
const pixelPitchMm = 0.012;
const detectorSize = 1024;

/** Read native CISSCAL storage geometry and the same shutter metadata used by ISIS. */
export function cassiniIssCalibration(label: string, expectedCamera: IssCamera): {
  camera: ObservationImageCamera;
  startTime: string;
  exposureSeconds: number;
  midTime?: string;
} {
  const field = (name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*'([^']+)'`).exec(label)?.[1];
  if (field('INSTRUMENT_ID') !== expectedCamera) throw new Error('VICAR instrument does not match the OPUS camera.');
  if (field('SHUTTER_STATE_ID') !== 'ENABLED') throw new Error('Calibrated projection requires a shutter-enabled exposure.');
  const mode = field('INSTRUMENT_MODE_ID');
  const summing = mode === 'FULL' ? 1 : mode === 'SUM2' ? 2 : mode === 'SUM4' ? 4 : undefined;
  if (!summing) throw new Error('The VICAR detector mode is unsupported.');
  const filters = /\bFILTER_NAME\s*=\s*\(\s*'([A-Z0-9]+)'\s*,\s*'([A-Z0-9]+)'\s*\)/.exec(label);
  if (!filters) throw new Error('The VICAR detector label does not identify both filters.');
  const filter = `${filters[1]}_${filters[2]}`;
  const source = calibration[expectedCamera];
  const focalMm = (source.focalMm as Readonly<Record<string, number>>)[filter];
  const focal = focalMm ?? source.defaultFocalMm;
  if (focal === undefined) throw new Error(`No ${expectedCamera} focal calibration for filters ${filter}.`);
  const startTime = field('START_TIME');
  const exposureSeconds = Number(/\bEXPOSURE_DURATION\s*=\s*([^\s]+)/.exec(label)?.[1]) / 1000;
  if (!startTime || !Number.isFinite(exposureSeconds) || exposureSeconds <= 0) {
    throw new Error('The VICAR detector label does not establish shutter timing.');
  }
  // ISIS detector centres are one-based. Each summed sample is centred on the
  // native pixels it combines, so the principal point in edge coordinates is
  // (512.5 - 0.5) / summing. Focal-plane transforms preserve VICAR row order.
  const size = detectorSize / summing;
  const focalPx = focal / (pixelPitchMm * summing);
  return {
    startTime, exposureSeconds, midTime: field('IMAGE_MID_TIME'),
    camera: {
      widthPx: size, heightPx: size, focalLengthPx: [focalPx, focalPx],
      principalPointPx: [size / 2, size / 2],
      radialK1: source.radialPerMmSquared * focal ** 2,
      calibrationSource: `${source.source} · ${mode} · ${filters[1]}/${filters[2]}${focalMm === undefined ? ' (ISIS NAC default focal length)' : ''}`,
    },
  };
}
