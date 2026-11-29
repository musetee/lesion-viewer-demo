# 数据来源与许可 / Data licence

> **本仓库所有影像与病灶均为 SYNTHETIC DEMO（合成演示数据），不含任何患者或机构数据，不可用于临床。**

## 1. 背景脑模板（公开数据）

| 项目 | 内容 |
|---|---|
| 模板 | **ICBM 152 Nonlinear Asymmetric 2009c** (`MNI152NLin2009cAsym`)，1 mm 版本 |
| 使用的文件 | `T2w`、`desc-brain_mask`、`label-WM/GM/CSF_probseg`（经 [TemplateFlow](https://www.templateflow.org) 下载） |
| 加工 | 重采样到 1.5 mm、裁剪到脑范围；用 T2w 并抑制 CSF 信号合成“类 FLAIR”对比度；仅保留脑内（去颅骨）。**不是真实 FLAIR 扫描。** |
| 来源 | https://www.templateflow.org/browse/ ；NIST/MNI：http://nist.mni.mcgill.ca/?p=904 |
| 许可 | MNI/McGill 的宽松许可（见下方原文）：允许为任何目的免费使用、复制、修改和分发，条件是在所有副本中保留版权声明；软件/数据按“原样”提供，不作任何担保。TemplateFlow 的该模板元数据写明 `License: See LICENSE file`。 |

模板 LICENSE 原文（TemplateFlow 随模板分发的 `LICENSE` 文件）：

```
Copyright (C) 1993–2004 Louis Collins, McConnell Brain Imaging Centre, Montreal Neurological Institute, McGill University.
Permission to use, copy, modify, and distribute this software and its documentation for any purpose and without fee is
hereby granted, provided that the above copyright notice appear in all copies. The authors and McGill University make
no representations about the suitability of this software for any purpose. It is provided “as is” without express or
implied warranty. The authors are not responsible for any data loss, equipment damage, property loss, or injury to
subjects or patients resulting from the use or misuse of this software package.
```

### 引用 / Citations

- Fonov VS, Evans AC, McKinstry RC, Almli CR, Collins DL. *Unbiased nonlinear average age-appropriate brain templates from birth to adulthood.* NeuroImage 47, Supplement 1, S102 (2009). https://doi.org/10.1016/S1053-8119(09)70884-5
- Fonov VS, Evans AC, Botteron K, Almli CR, McKinstry RC, Collins DL, BDCG. *Unbiased average age-appropriate atlases for pediatric studies.* NeuroImage 54(1), 313–327 (2011). https://doi.org/10.1016/j.neuroimage.2010.07.033
- Ciric R, Thompson WH, Lorenz R, et al. *TemplateFlow: FAIR-sharing of multi-scale, multi-species brain models.* Nature Methods 19, 1568–1571 (2022). https://doi.org/10.1038/s41592-022-01681-2

## 2. 程序合成的部分（本项目生成，无外部许可限制）

- 白质病灶（噪声椭球）、新发/增大/缩小/消失/稳定/对比度变化的设定、t1 的刚性错位与重新配准、偏置场、Rician 噪声；
- GT 变化标签、病灶清单、“模型预测”概率图（GT + 扰动，含假阳性/漏检/类型错误）。

均由 `scripts/make_synthetic_pair.py` 在固定随机种子（默认 `20260101`）下生成，可完全复现。这些合成数据以与代码相同的方式随项目提供；模板衍生部分请同时遵守上面的版权声明与引用要求。

## 3. 软件依赖许可

- `@niivue/niivue`（BSD-2-Clause）：已打包进 `assets/app.js` 与 `viewer_standalone.html`。
- `esbuild`（MIT，仅构建期）；Python：numpy / scipy / nibabel / scikit-image / templateflow / playwright / pillow（各自开源许可）。

## 4. 回退方案

若模板下载失败，`make_synthetic_pair.py` 自动退回**纯程序生成的椭球脑 phantom**，并在 `lesions.json` 的 `background` 字段与查看器数据中标明 `PROCEDURAL PHANTOM`（也可用 `--phantom` 强制）。本次交付使用的是 MNI ICBM152 2009c 模板（下载成功）。
