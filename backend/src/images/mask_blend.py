"""Soft-mask compositing helpers shared by the image worker."""
from PIL import ImageFilter


def feather_alpha(alpha, feather):
    """Dilate a soft alpha edge then feather it, retaining brush opacity."""
    feather = max(0, int(feather))
    if feather:
        alpha = alpha.filter(ImageFilter.MaxFilter(feather * 2 + 1))
        alpha = alpha.filter(ImageFilter.GaussianBlur(feather))
    return alpha
