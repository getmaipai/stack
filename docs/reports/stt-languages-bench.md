# Speech bench: Parakeet v3 vs Whisper large v3 turbo

Generated 2026-12-17. 90 FLEURS test clips, 30 per language: Latin American Spanish, Brazilian Portuguese, English.

| Engine | Language | Clips | WER | Lang detect | Sec/clip |
| --- | --- | --- | --- | --- | --- |
| parakeet-tdt-0.6b-v3 | English | 30 | 5.83% | n/a | 0.12 |
| parakeet-tdt-0.6b-v3 | Spanish (LatAm) | 30 | 1.28% | n/a | 0.12 |
| parakeet-tdt-0.6b-v3 | Portuguese (BR) | 30 | 4.97% | n/a | 0.12 |
| whisper-large-v3-turbo | English | 30 | 6.67% | 100.0% | 0.27 |
| whisper-large-v3-turbo | Spanish (LatAm) | 30 | 2.14% | 100.0% | 0.27 |
| whisper-large-v3-turbo | Portuguese (BR) | 30 | 4.86% | 100.0% | 0.27 |

Note: FLEURS is read speech recorded in the studio style of the source readings, not room speech with far-field mics, noise or overlapping talk.

Verdict: keep mlx-community/parakeet-tdt-0.6b-v3. Pooled WER 4.03% vs 4.49% and it is faster (0.12 s/clip vs 0.27).
The two pooled word error rates differ by under two points (4.03% vs 4.49%), so on 30 clips per language they cannot be told apart. Pick on speed and on whether you need language detection, then repeat on more clips.

By language (under two points apart counts as a tie):
- English: tie (Parakeet 5.83%, Whisper 6.67%).
- Spanish (LatAm): tie (Parakeet 1.28%, Whisper 2.14%).
- Portuguese (BR): tie (Parakeet 4.97%, Whisper 4.86%).
Whisper language detection: en 100.0%, es 100.0%, pt 100.0%. Parakeet reports no language, so anything needing it has to come from Whisper.
