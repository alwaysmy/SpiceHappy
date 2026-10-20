import { describe, expect, it } from 'vitest';
import { parseTinaPdb } from '../src/core/tina/pdb.js';

const SAMPLE = `OP-07C=TO5_8P DIP8 (1@NC 2@In- 3@In+ 4@V- 5@NC 6@Out 7@V+ 8@NC);
IRFR222=TO252AA (G D S);
uA741C=DIP8 (NC In- In+ V- NC Out V+ NC);
`;

describe('TINA.PDB 封装 pin 名称库解析', () => {
  it('解析 number@name 与无编号 pin 两种形式', () => {
    const parts = parseTinaPdb(SAMPLE);
    const op = parts.get('OP-07C')!;
    expect(op).toHaveLength(1);
    expect(op[0]!.pins.map((p) => `${p.number}:${p.name}`)).toEqual([
      '1:NC', '2:In-', '3:In+', '4:V-', '5:NC', '6:Out', '7:V+', '8:NC',
    ]);
    expect(parts.get('IRFR222')![0]!.pins.map((p) => p.name)).toEqual(['G', 'D', 'S']);
    expect(parts.get('uA741C')![0]!.pins.map((p) => `${p.number}:${p.name}`)).toEqual([
      '1:NC', '2:In-', '3:In+', '4:V-', '5:NC', '6:Out', '7:V+', '8:NC',
    ]);
  });
});

