import struct
from collections import Counter
exec(open('static_dec6.py', encoding='utf-8').read().split('crib = ')[0])
ks = open('ks_ground.bin', 'rb').read()
ks_words = struct.unpack('<8I', ks[:32])
ks_cnt = Counter(ks_words)
states = []
for ka in (0, 1):
    P = list(PI)
    j = 0
    if ka:
        P, segs, j = transform(P, struct.unpack('<32I', (KEY + b' ' * 88)), j)
        states += [(f'ka{ka}s{si}', s) for si, s in enumerate(segs)]
        states.append((f'ka{ka}P', P))
    for fn, feed in (('ct', ks[:128]), ('key', KEY + b' ' * 88), ('zeros', b' ' * 128)):
        P2, segs2, j2 = transform(list(P), struct.unpack('<32I', (feed + b' ' * 128)[:128]), j)
        states += [(f'ka{ka}{fn}s{si}', s) for si, s in enumerate(segs2)]
        states.append((f'ka{ka}{fn}P', P2))
for name, s in states:
    sc = Counter(s)
    common = sum((sc & ks_cnt).values())
    if common >= 2:
        print(f'{name}: {common}/8', [hex(x) for x in s])
print('done')
