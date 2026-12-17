# Read-text bench: vision_read vs RapidOCR

Generated stand-in pictures (rendered screens and labels), not photos.

| Reader | Language | Pictures | CER | Accent recall |
| --- | --- | --- | --- | --- |
| vision_read | en | 10 | 7.52% | n/a |
| vision_read | es | 10 | 8.37% | 96.4% |
| vision_read | pt_br | 10 | 8.01% | 90.5% |
| rapidocr | en | 10 | 7.37% | n/a |
| rapidocr | es | 10 | 8.37% | 92.9% |
| rapidocr | pt_br | 10 | 7.81% | 95.2% |

Speed: vision_read 0.172 s/picture, rapidocr 0.183 s/picture.

Verdict: keep rapidocr. It scored lower CER (7.88% vs 7.99%) though slower (0.183 s/picture vs 0.172).
The two are within one point of character error, which these 30 generated pictures cannot separate. RapidOCR is already shipped by Home and runs on every hub, so it is the safer one to keep; repeat on real photos before relying on this.
